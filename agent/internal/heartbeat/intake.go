package heartbeat

import (
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/observability"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// Command intake (#14621). A command reaches the agent on three paths: over the
// websocket, in a heartbeat response, and there either through a worker pool or,
// for a lifecycle command, past it. The same id can come on several of them, and
// again after a restart. Every delivery of a server-tracked command goes through
// admit, and at most one of them runs it.

// admission says what becomes of one delivery.
type admission int

const (
	// admitted: this delivery runs the command.
	admitted admission = iota + 1
	// duplicate: another delivery runs it, ran it or refused it. The answer is
	// that delivery's result, if it is stored, or none.
	duplicate
	// ignored: nothing may be sent for this delivery.
	ignored
	// notRecorded: the server may ask about this delivery later (mustBeRecorded),
	// and the store could not record it. It must not run: the store would deny it,
	// and the server would send the command again.
	notRecorded
)

// acceptanceNotRecordedError answers a notRecorded delivery. The first word is
// what the server and an operator can look for.
const acceptanceNotRecordedError = "acceptance_not_recorded: the command was not run, because the agent could not record it on this device's disk; the disk may be full or failing"

// maxHandled bounds the commands kept in memory. It is the store's own bound for
// acknowledged ones.
const maxHandled = 20_000

// handledCommands is what this process did with each command it took on or
// refused, up to the last maxHandled: one delivery of an id is let through, ever.
// Ids are compared in lower case, as in the store. The zero value is ready.
type handledCommands struct {
	mu    sync.Mutex
	byID  map[string]handledCommand
	order []string // oldest first
	// arriving holds the ids whose deliveries are not decided on yet: they wait
	// for their record or for their turn, and nothing else knows of them.
	arriving map[string]*arrival
}

type handledCommand struct {
	// over: it ended, or was refused. Until then it is queued or runs.
	over bool
	// refusal is why it was refused, if that is not in the outbox to be read.
	refusal string
	// script: a script_cancel can name it. started: it no longer waits in a pool.
	script, started bool
	// cancelledBy is the script_cancel that stopped it before it started.
	cancelledBy string
	// givenUp: the server was told, or is about to be, that the agent never
	// accepted it (reconcile.go).
	givenUp bool
}

// arrival is the undecided deliveries of one command.
type arrival struct {
	deliveries int
	script     bool
	// fresh: the store did not list the command when the first of these arrived. If
	// it does by now, one of them had it recorded.
	fresh bool
	// cancelled closes when a script_cancel refuses the command.
	cancelled chan struct{}
}

// cancelledRefusal is what the executor says of a script that was cancelled
// before it started.
const cancelledRefusal = "cancelled before execution started"

// answer is the result of a command that was refused. ok is false if it was not,
// or if its result is in the outbox.
func (c handledCommand) answer() (result tools.CommandResult, ok bool) {
	if c.over && c.refusal != "" && c.cancelledBy != "" {
		return cancelledBeforeStart(c.cancelledBy), true
	}
	return notRun(c.refusal), c.refusal != ""
}

// cancelledBeforeStart is the result of a script that cancelID stopped before it
// started, as the executor puts it.
func cancelledBeforeStart(cancelID string) tools.CommandResult {
	return tools.CommandResult{Status: "failed", ExitCode: -1, Error: cancelledRefusal, Cancelled: true, CancelledByCommandID: cancelID}
}

func isScriptCommand(cmdType string) bool {
	return cmdType == tools.CmdScript || cmdType == tools.CmdRunScript
}

// arrive notes a delivery that is not decided on yet, until depart. listed: the
// store knows the command. The channel closes when it is cancelled meanwhile.
func (c *handledCommands) arrive(cmd Command, listed bool) (cancelled <-chan struct{}) {
	id := strings.ToLower(cmd.ID)
	c.mu.Lock()
	defer c.mu.Unlock()
	a := c.arriving[id]
	if a == nil {
		if c.arriving == nil {
			c.arriving = make(map[string]*arrival)
		}
		a = &arrival{script: isScriptCommand(cmd.Type), fresh: !listed, cancelled: make(chan struct{})}
		c.arriving[id] = a
	}
	a.deliveries++
	return a.cancelled
}

func (c *handledCommands) depart(id string) {
	id = strings.ToLower(id)
	c.mu.Lock()
	defer c.mu.Unlock()
	if a := c.arriving[id]; a.deliveries > 1 {
		a.deliveries--
	} else {
		delete(c.arriving, id)
	}
}

// cancel stops a script that has not started: none of its deliveries starts it
// any more. It reports whether that is so, also if an earlier one stopped it. For
// everything else it does nothing.
func (c *handledCommands) cancel(id, cancelID string) bool {
	id = strings.ToLower(id)
	c.mu.Lock()
	defer c.mu.Unlock()
	if cmd, known := c.byID[id]; known && !cmd.givenUp {
		if cmd.cancelledBy == "" && cmd.script && !cmd.started && !cmd.over {
			cmd.cancelledBy = cancelID
			c.byID[id] = cmd
		}
		return cmd.cancelledBy != ""
	}
	a := c.arriving[id]
	if a == nil || !a.script || !a.fresh { // what the store lists has run, or was given up
		return false
	}
	c.putLocked(id, handledCommand{over: true, refusal: cancelledRefusal, cancelledBy: cancelID})
	close(a.cancelled)
	return true
}

// start notes that a script leaves its pool to be run. If it was cancelled there
// it must not run, and this returns by which command.
func (c *handledCommands) start(id string) (cancelledBy string) {
	id = strings.ToLower(id)
	c.mu.Lock()
	defer c.mu.Unlock()
	cmd, ok := c.byID[id]
	if ok && cmd.cancelledBy == "" {
		cmd.started = true
		c.byID[id] = cmd
	}
	return cmd.cancelledBy
}

// taken is what handledCommands makes of one delivery.
type taken int

const (
	// takenOn: this delivery goes on, to run or to be refused.
	takenOn taken = iota
	// takenBefore: another one did.
	takenBefore
	// takenBack: the agent has told the server that it never accepted the
	// command, and this is not the re-send that follows.
	takenBack
)

// add reports whether this is the first delivery of id, which then goes on.
func (c *handledCommands) add(id string) bool {
	return c.take(Command{ID: id}, handledCommand{}) == takenOn
}

// take lets the first delivery of a command go on, as the given entry: one that
// is refused is over from the start, in one step, or it would pass for one that
// runs, and adopt would leave the record of another delivery open for it.
func (c *handledCommands) take(cmd Command, as handledCommand) taken {
	id := strings.ToLower(cmd.ID)
	as.script = isScriptCommand(cmd.Type)
	c.mu.Lock()
	defer c.mu.Unlock()
	prev, known := c.byID[id]
	switch {
	case known && !prev.givenUp:
		return takenBefore
	case known && cmd.RedeliveryOf == "":
		return takenBack
	}
	c.putLocked(id, as)
	return takenOn
}

// recordedHere reports, for a command the store lists as accepted, whether that
// is the work of a delivery that is still arriving.
func (c *handledCommands) recordedHere(id string) bool {
	id = strings.ToLower(id)
	c.mu.Lock()
	defer c.mu.Unlock()
	_, settled := c.byID[id]
	a := c.arriving[id]
	return !settled && a != nil && a.fresh
}

// knows reports whether this process has to do with id, other than having given
// it up.
func (c *handledCommands) knows(id string) bool {
	id = strings.ToLower(id)
	c.mu.Lock()
	defer c.mu.Unlock()
	cmd, known := c.byID[id]
	return known && !cmd.givenUp || c.arriving[id] != nil
}

// giveUp has none but a re-send of id go on from now, and reports whether that
// comes in time: no delivery of it was let through or refused. One that is not
// decided on yet will not be let through.
func (c *handledCommands) giveUp(id string) bool {
	id = strings.ToLower(id)
	c.mu.Lock()
	defer c.mu.Unlock()
	if cmd, known := c.byID[id]; known {
		return cmd.givenUp
	}
	c.putLocked(id, handledCommand{over: true, givenUp: true})
	return true
}

func (c *handledCommands) putLocked(id string, as handledCommand) {
	if c.byID == nil {
		c.byID = make(map[string]handledCommand)
	}
	if _, listed := c.byID[id]; listed {
		c.byID[id] = as
		return
	}
	for range c.order {
		if len(c.order) < maxHandled {
			break
		}
		oldest := c.order[0]
		c.order = c.order[1:]
		if c.byID[oldest].over {
			delete(c.byID, oldest)
		} else {
			c.order = append(c.order, oldest) // still going on
		}
	}
	c.byID[id] = as
	c.order = append(c.order, id)
}

// end marks id as over. refusal is empty unless it was refused.
func (c *handledCommands) end(id, refusal string) {
	id = strings.ToLower(id)
	c.mu.Lock()
	defer c.mu.Unlock()
	if cmd, ok := c.byID[id]; ok {
		cmd.over, cmd.refusal = true, refusal
		c.byID[id] = cmd
	}
}

func (c *handledCommands) get(id string) (cmd handledCommand, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	cmd, ok = c.byID[strings.ToLower(id)]
	return cmd, ok
}

// lifecycleRecordWait is how long a lifecycle command waits to be recorded: it
// stops other work, or someone looks at its answer.
const lifecycleRecordWait = time.Second

// mustBeRecorded reports whether cmd must not run without a record. The server
// can come to ask what became of a delivery if it named a session and the server
// offered reconcile on the connection that brought it. A heartbeat names a
// session only where that is so (heartbeatSession), so there the session says it
// all. A re-send is sent only by a server that asks, and would stay bound, for a
// second copy to run after a restart. The lifecycle commands are never sent again.
//
// A websocket delivery under a session on a connection that offered nothing may
// run without a record, or no command would run on a full disk. The process that
// handed it over can still have noted it, by a switch of its own; that it counts
// such a delivery as one to an unknown session is the server's part (#14985).
//
// The welcome can come after the command. While it is not known what it says,
// undecided is a channel that closes when it is.
func (h *Heartbeat) mustBeRecorded(cmd Command) (must bool, undecided <-chan struct{}) {
	switch {
	case isLifecycleCommand(cmd.Type):
		return false, nil
	case cmd.RedeliveryOf != "":
		return true, nil
	case cmd.session == "":
		return false, nil
	case cmd.polled:
		return true, nil
	case cmd.reconcile == nil:
		return false, nil
	}
	select {
	case <-cmd.reconcile.Known():
		return cmd.reconcile.Offered(), nil
	default:
		return false, cmd.reconcile.Known()
	}
}

// heartbeatSession is the session to name on a heartbeat, "" for none. The
// process that answers a heartbeat notes what it hands over by its own switch,
// and may ask later. So a session is named only while the welcome of the
// connection the agent has now offered reconcile: only then is a command of the
// answer refused where it cannot be recorded. It never waits for the disk.
func (h *Heartbeat) heartbeatSession() string {
	h.mu.Lock()
	ws := h.wsClient
	h.mu.Unlock()
	if ws == nil || !ws.HasServerCapability(websocket.CommandReconcileCapability) {
		return ""
	}
	return h.commandJournal.Session()
}

// refusable is mustBeRecorded for a command that is not recorded. It waits for a
// welcome that is not read yet until the deadline. A server that has sent none by
// then may still offer reconcile, and come to ask about this delivery.
func (h *Heartbeat) refusable(cmd Command, deadline time.Time, cancelled <-chan struct{}) bool {
	for {
		must, undecided := h.mustBeRecorded(cmd)
		if undecided == nil {
			return must
		}
		timer := time.NewTimer(time.Until(deadline))
		select {
		case <-undecided:
			timer.Stop()
		case <-cancelled:
			timer.Stop()
			return false
		case <-timer.C:
			return true
		}
	}
}

// admit decides what to do with one delivery of cmd, and records the command
// when it is to run. It waits for the disk, but not for ever: storeRecordWait for
// a command that must be recorded, storeCallWait for another, and that one not at
// all while the store does not answer anybody, unless the welcome that decides
// which of them it is has yet to come.
//
// The store decides what an earlier process has to say about the id, and
// h.handled what this one has: also about an id the store dropped in a rotation
// or could not record. A command with a stored result never runs, nor does a
// script that is cancelled while it waits here: nobody waits for its record then.
func (h *Heartbeat) admit(cmd *Command) (decided admission) {
	defer func() {
		if decided != admitted {
			cmd.turn.leave() // the answer may wait for the disk
		}
	}()
	if !journalable(*cmd) {
		if cmd.RedeliveryOf != "" {
			return h.ignore(*cmd, "the server sends such a command only once")
		}
		return admitted // executeCommand sorts out duplicates of those that have any
	}

	id, delivery := cmd.ID, *cmd
	delivery.Payload = nil // what waits for a dead disk must not hold it
	expected := h.commandJournal.Preview(delivery)
	cancelled := h.handled.arrive(delivery, expected != cmdstore.Run && expected != cmdstore.RunRedelivery)
	depart := sync.OnceFunc(func() { h.handled.depart(id) })
	defer depart()
	// A command that was given up. It can still be cancelled until it departs: then
	// no re-send is wanted, and its answer says that it was cancelled.
	givenUp := func() admission {
		depart()
		select {
		case <-cancelled:
			return duplicate
		default:
			return h.ignore(delivery, "")
		}
	}
	// A record that lands late waits until it is known what became of the
	// delivery.
	known := make(chan struct{})
	defer close(known)
	start := time.Now()
	guard := h.commandJournal.guard()
	decision, err := h.commandJournal.Intake(delivery, cancelled, func() time.Duration {
		must, undecided := h.mustBeRecorded(delivery)
		switch {
		case must, undecided != nil:
			return guard.recordWait
		case guard.isStalled():
			return 0
		case isLifecycleCommand(delivery.Type):
			return min(lifecycleRecordWait, guard.wait)
		}
		return guard.wait
	}, func(decision cmdstore.IntakeDecision) {
		<-known
		switch decision {
		case cmdstore.Run, cmdstore.RunRedelivery:
			h.adopt(delivery)
		}
	})
	if decision == cmdstore.DuplicateRunning && h.handled.recordedHere(id) {
		// Another delivery of it had it recorded and is not decided on yet. The record
		// is the command's, and it runs in the place of the one that came first.
		decision = cmdstore.Run
	}
	switch decision {
	case cmdstore.DuplicateRunning, cmdstore.ReplayResult:
		log.Debug("skipping duplicate command", logging.KeyCommandID, id)
		return duplicate
	case cmdstore.DuplicateDone:
		log.Debug("skipping duplicate command", logging.KeyCommandID, id)
		return ignored
	case cmdstore.IgnoreDisowned:
		return givenUp()
	}
	recorded := decision != cmdstore.NotDurable
	refused := !recorded && guard != nil && h.refusable(delivery, start.Add(guard.recordWait), cancelled)
	var as handledCommand
	if refused {
		as = handledCommand{over: true, refusal: acceptanceNotRecordedError}
	}
	// One that runs does so after all that arrived before it. A refusal and the
	// answer to a duplicate need not wait.
	if !refused && !h.hasStoredResult(id) {
		cmd.turn.await(cancelled)
	}
	took := takenBefore
	if !h.hasStoredResult(id) {
		took = h.handled.take(delivery, as)
	}
	if took != takenOn {
		cmd.turn.leave() // the rest may wait for the disk
		if recorded {
			h.adopt(delivery)
		}
		if took == takenBack {
			return givenUp()
		}
		log.Debug("skipping duplicate command", logging.KeyCommandID, id)
		return duplicate
	}
	if refused {
		cmd.turn.leave()
		log.Error("refusing a command that cannot be recorded", logging.KeyCommandID, id, "type", cmd.Type, "error", err.Error())
		return notRecorded
	}
	cmd.admitted = true
	return admitted
}

// adopt deals with a record the store made for a delivery that does not run the
// command. While another one still does, or waits to, the record is that one's:
// it ends with it, and a crash before that has it reported.
func (h *Heartbeat) adopt(cmd Command) {
	handled, known := h.handled.get(cmd.ID)
	refusal, refused := handled.answer()
	switch {
	case known && !handled.over:
	case refused:
		// With the record there nobody will ask about the command again, and the
		// refusal may have been lost on its way. Now it can perhaps be stored; if
		// not, the record stays open. Not here: the intake queue may wait for this.
		h.commandJournal.guard().lates.Go(func() {
			h.storeResult(cmd, wsResultOf(cmd, refusal), false)
		})
	default:
		h.commandJournal.Close(cmd.ID)
	}
}

// commandEnded marks a command as over once its result is stored or was handed
// off, and its record closed.
func (h *Heartbeat) commandEnded(id string) { h.handled.end(id, "") }

// commandRefused is commandEnded for a command that did not run. A refusal that
// is not in the outbox is remembered, for the next delivery that asks.
func (h *Heartbeat) commandRefused(id, reason string) {
	if h.hasStoredResult(id) {
		reason = ""
	}
	h.handled.end(id, reason)
}

// ignore notes a delivery that is neither run nor answered. Without a reason it
// is what cmdstore.IgnoreDisowned stands for.
func (h *Heartbeat) ignore(cmd Command, reason string) admission {
	total := h.ignoredCommands.Add(1)
	switch {
	case reason != "":
	case h.commandJournal.guard() == nil:
		reason = "a re-send, and without a command store nothing says what it is bound to"
	default:
		reason = "a late original of a command the agent said it never accepted, or a re-send that answer was not about"
	}
	log.Warn("ignoring a delivery of a command", logging.KeyCommandID, cmd.ID, "type", cmd.Type,
		"resend", cmd.RedeliveryOf != "", "reason", reason, "command_ignored_total", total)
	return ignored
}

// hasStoredResult never waits for the disk.
func (h *Heartbeat) hasStoredResult(commandID string) bool {
	if h.resultOutbox == nil {
		return false
	}
	_, ok := h.resultOutbox.lookup(commandID)
	return ok
}

// duplicateAnswer answers a second delivery over the websocket: with the result,
// if it is stored, with the refusal, if there was one, and else with nothing. The
// delivery that produced the result submits it over REST.
func (h *Heartbeat) duplicateAnswer(cmd Command) websocket.CommandResult {
	if h.resultOutbox != nil {
		if stored, ok := h.resultOutbox.Get(cmd.ID); ok {
			return stored
		}
	}
	handled, _ := h.handled.get(cmd.ID)
	if refusal, ok := handled.answer(); ok {
		return wsResultOf(cmd, refusal)
	}
	return duplicateResult(cmd)
}

// duplicateResult is the marker for "nothing to send": the client drops it.
func duplicateResult(cmd Command) websocket.CommandResult {
	return websocket.CommandResult{CommandID: cmd.ID, Status: "duplicate"}
}

const (
	poolFullError     = "command rejected, worker pool full"
	shuttingDownError = "agent is shutting down"
)

// notRun is the result of a command that was refused. The exit code is
// synthetic: no process ran (see tools.CommandResult.ExitCode).
func notRun(reason string) tools.CommandResult {
	return tools.CommandResult{Status: "failed", ExitCode: 1, Error: reason}
}

// polledIntakeWait bounds how long a heartbeat waits until the commands of its
// response are recorded and queued. Normally that is a matter of milliseconds,
// and what follows in the beat then finds them in the pool, as it always has. If
// the disk takes longer the beat goes on without them.
const polledIntakeWait = 5 * time.Second

// takeTurn gives a command its place in the order of arrival. One that never
// waits for a record has none, and a lifecycle command must not wait for others.
func (h *Heartbeat) takeTurn(cmd Command) *turn {
	if !journalable(cmd) || isLifecycleCommand(cmd.Type) {
		return nil
	}
	return h.order.enter()
}

// takePolled hands the commands of a heartbeat response to their pools, in
// order. Recording them waits for the disk, so it does not happen here: this
// runs on the heartbeat. Each command waits for its own record from now on, all
// of them at once, so none is held back by those before it for longer than
// storeRecordWait.
func (h *Heartbeat) takePolled(cmds []Command) {
	if len(cmds) == 0 {
		return
	}
	h.polledMu.Lock()
	for _, cmd := range cmds {
		cmd.polled = true
		cmd.turn = h.takeTurn(cmd)
		decided := make(chan admission, 1)
		go func() {
			defer close(decided)
			defer observability.Recoverer("heartbeat.takePolled")
			decided <- h.admitPolled(&cmd)
		}()
		// #3525: the same bypass executeCommandViaPool applies on the WebSocket
		// side. Without it a cancel delivered by the heartbeat poll would queue
		// behind the script it is meant to stop.
		if isLifecycleCommand(cmd.Type) {
			go func() {
				verdict := <-decided // before cmd is read: admit writes to it
				h.routePolled(cmd, verdict)
			}()
			continue
		}
		h.polled.Add(func() {
			verdict := <-decided
			defer cmd.turn.leave()
			h.routePolled(cmd, verdict)
		})
	}
	h.polledMu.Unlock()
	timer := time.NewTimer(polledIntakeWait)
	defer timer.Stop()
	select {
	case <-h.polled.Flushed():
	case <-timer.C:
		log.Warn("commands of this heartbeat still wait to be recorded; going on without them", "waiting", h.polled.Len())
	case <-h.stopChan:
	}
}

func (h *Heartbeat) admitPolled(cmd *Command) admission {
	if !h.accepting.Load() {
		// Not recorded either: the agent has not taken it on.
		log.Warn("rejecting command, agent shutting down", logging.KeyCommandID, cmd.ID)
		return ignored
	}
	return h.admit(cmd)
}

// routePolled runs on the intake queue, which nothing here may hold up.
func (h *Heartbeat) routePolled(cmd Command, a admission) {
	switch a {
	case admitted:
		if isLifecycleCommand(cmd.Type) {
			h.processCommand(cmd) // on a goroutine of its own
			return
		}
		if !h.dispatchPolledCommand(cmd) && cmd.admitted {
			reason := poolFullError
			if !h.accepting.Load() {
				reason = shuttingDownError
			}
			h.answers.Go(func() { h.refusePolled(cmd, notRun(reason), true) })
		}
	case duplicate:
		h.answers.Go(func() { h.answerPolledDuplicate(cmd) })
	case notRecorded:
		// Not stored first: the disk has just failed, or does not answer.
		h.answers.Go(func() { h.refusePolled(cmd, notRun(acceptanceNotRecordedError), false) })
	}
}

// refusePolled reports a polled command that did not run.
func (h *Heartbeat) refusePolled(cmd Command, refusal tools.CommandResult, store bool) {
	result := wsResultOf(cmd, refusal)
	var receipt resultReceipt
	if store {
		receipt = h.storeResult(cmd, result, false)
		h.commandRefused(cmd.ID, refusal.Error)
	}
	h.deliverPolled(cmd, refusal, result, receipt)
}

// answerPolledDuplicate sends the stored result of a command that arrived again
// in a heartbeat response: the server asks for it on the one route such an agent
// is sure to have. If that fails it stays stored, for the next connect.
func (h *Heartbeat) answerPolledDuplicate(cmd Command) {
	if h.resultOutbox == nil {
		return
	}
	stored, gen, ok := h.resultOutbox.fetch(cmd.ID)
	if !ok {
		handled, _ := h.handled.get(cmd.ID)
		if refusal, ok := handled.answer(); ok {
			h.refusePolled(cmd, refusal, false)
			return
		}
		log.Debug("skipping duplicate command", logging.KeyCommandID, cmd.ID)
		return
	}
	if err := h.submitCommandResult(cmd.ID, restResultOf(stored)); err != nil {
		log.Warn("could not send a stored command result again", logging.KeyCommandID, cmd.ID, "error", err.Error())
		return
	}
	h.onResultAcceptedOverREST(cmd.ID, resultReceipt{gen: gen})
}

// restResultOf is a stored result as the REST route takes it.
func restResultOf(r websocket.CommandResult) tools.CommandResult {
	return tools.CommandResult{
		Status: r.Status, ExitCode: r.ExitCode, Stdout: r.Stdout, Stderr: r.Stderr,
		Error: r.Error, ErrorCode: r.ErrorCode, Result: r.Result,
		Cancelled: r.Cancelled, CancelledByCommandID: r.CancelledByCommandID, RestorePoint: r.RestorePoint,
	}
}

// recoverCommands deals with what earlier processes left: their unfinished
// commands are reported, and the ones that cannot be yet are kept from running
// again. Call it once, before any command is taken.
func (h *Heartbeat) recoverCommands() {
	if h.commandJournal != nil && h.commandJournal.store != nil {
		h.commandJournal.store.onSession = h.announceSession
	}
	h.commandJournal.Recover(h.resultOutbox)
	for _, id := range h.commandJournal.Unresolved() {
		h.handled.add(id)
	}
	if h.commandJournal != nil && h.commandJournal.inUse.Load() {
		ticker := time.NewTicker(predecessorTick)
		go func() {
			defer ticker.Stop()
			h.awaitPredecessor(ticker.C)
		}()
	}
}

// predecessorTick is how often an agent whose store another process has looks
// whether that process is gone. A variable for the tests only.
var predecessorTick = 10 * time.Second

// awaitPredecessor reports what another agent process was running once it is
// gone. This process does not take over the store: it has none until its next
// start.
func (h *Heartbeat) awaitPredecessor(tick <-chan time.Time) {
	for {
		select {
		case <-h.stopChan:
			return
		case <-tick:
		}
		if h.commandJournal.RecoverFromPredecessor(h.resultOutbox) {
			for _, id := range h.commandJournal.Unresolved() {
				h.handled.add(id)
			}
			h.flushOutboxIfConnected()
			return
		}
	}
}

// sessionAnnounceDelay lets an answer that is on its way through the websocket
// client go out before the connection is dropped.
const sessionAnnounceDelay = time.Second

// sessionHoldMax bounds how long a remote session holds back the reconnect that
// names a new session. A terminal that was closed while the agent was away stays
// open here for good.
const sessionHoldMax = 8 * time.Hour

// announceSession makes the websocket reconnect if the server was told another
// session than the current one. Heartbeats name the current one anyway.
//
// A reconnect only to name a session waits while a remote session goes over the
// connection; tendStore asks again. One to withdraw a session does not: until then
// every command that the store cannot record is refused.
func (h *Heartbeat) announceSession() {
	time.AfterFunc(sessionAnnounceDelay, func() {
		if h.commandJournal.Session() != "" && h.relaysRemoteSession() && h.commandJournal.guard().sessionAge() < sessionHoldMax {
			return
		}
		h.mu.Lock()
		ws := h.wsClient
		h.mu.Unlock()
		if ws != nil {
			ws.ReconnectIfSessionChanged()
		}
	})
}

// relaysRemoteSession reports whether a terminal, a tunnel or a desktop stream
// goes over the websocket. The server ends a tunnel if data comes for it while the
// agent is away, and what is typed into the others is lost. A WebRTC desktop has a
// connection of its own.
func (h *Heartbeat) relaysRemoteSession() bool {
	return h.terminalMgr != nil && h.terminalMgr.GetSessionCount() > 0 ||
		h.tunnelMgr != nil && h.tunnelMgr.ActiveCount() > 0 ||
		h.wsDesktopMgr != nil && h.wsDesktopMgr.ActiveCount() > 0
}
