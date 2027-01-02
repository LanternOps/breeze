package heartbeat

import (
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/observability"
	"github.com/breeze-rmm/agent/internal/offload"
)

// commandStore is what the heartbeat uses of cmdstore.Store.
type commandStore interface {
	// These wait for the disk, or for another call that does, and no disk
	// promises to answer.
	Intake(id, typ, redeliveryOf string) (cmdstore.IntakeDecision, cmdstore.Identity, error)
	Finish(id string) (cmdstore.Identity, error)
	Acked(id string) error
	Disown(id, requestID string) (cmdstore.Identity, error)
	Renew() error
	Recover() error
	Close() error
	// These never wait.
	Preview(id, typ, redeliveryOf string) cmdstore.IntakeDecision
	Lookup(id string) (cmdstore.Entry, bool)
	Unfinished() []cmdstore.CommandRef
	Identity() cmdstore.Identity
	Degraded() bool
}

const (
	// storeOpenWait bounds how long a starting agent waits for the store. An
	// agent that has given up runs without one until its next start.
	storeOpenWait = 10 * time.Second
	// storeInUseWait is how long a starting agent waits for its predecessor to
	// let go of the store. Windows frees the lock of a dead process a moment
	// late.
	storeInUseWait = 2 * time.Second
	// storeCallWait is how long the store may take to complete one call. If none
	// completes for that long while some wait, the disk is taken to be stuck. A
	// result waits as long for the record that its command ended, and a command
	// that may run without a record for its own.
	storeCallWait = 10 * time.Second
	// storeRecordWait bounds the wait of a command that must not run without a
	// record: refusing it is worse than running it late.
	storeRecordWait = time.Minute
	// storeResumeAfter is how long the store must have gone without a failure
	// before the server is told a session again, which costs a reconnect. It
	// doubles with every relapse, up to storeResumeMax, for a disk that is full on
	// and off, and starts over when the store has worked for storeResumeMax.
	storeResumeAfter = time.Minute
	storeResumeMax   = time.Hour
	// storeRetryMax bounds the doubling pause between two tries to write (mend).
	// The first comes with the first look. If the store has failed to record a
	// command, each also waits for the pause of storeResumeAfter.
	storeRetryMax = 10 * time.Minute
	// storeCloseWait bounds Stop's wait. The process ends right after it, which
	// frees the store too.
	storeCloseWait = time.Second
)

// errStoreStalled: the store did not answer in time. It may still record the
// command.
var errStoreStalled = errors.New("the command store waits for a disk that does not answer")

// storeGuard is the heartbeat's side of the command store: it bounds the wait at
// intake, and decides whether the server is told the store's session.
//
// The server may later ask what became of a command only if it was handed over
// under a session. So a session is named only while the store can record what
// arrives; a command handed over without one is never asked about, never sent
// again, and may run without a record, as it did before there was a store.
//
// What was handed over under the session before the store failed can have run
// without a record too: the store will never list it, and after a restart nothing
// else knows of it. So this process never names the session again that it has
// withdrawn. It trusts the store anew only under a new identity (try), which
// answers for nothing that came before, whatever still arrives, runs or ends of
// it. If the process ends first, the next one does answer for the old session. It
// is the server that notes no session for a delivery that may run without a
// record (#14985).
type storeGuard struct {
	store commandStore
	// onSession runs when Session's answer may have changed. It must not block.
	onSession func()

	wait, recordWait       time.Duration
	resumeAfter, resumeMax time.Duration

	// behind records what nobody waits for while the store does not answer.
	behind offload.Queue
	// lates tracks the decisions that came too late. Only tests wait for them.
	lates sync.WaitGroup

	mu sync.Mutex // never held across disk work
	// calls counts the calls the store has not completed. progress is when it
	// last completed one, or got the first of these.
	calls    int
	progress time.Time
	// unlanded holds the ids of the intakes given up on that are not decided.
	unlanded map[string]struct{}
	// failing: the store could not record a command, last at failedAt. It is
	// trusted again once it has taken a new identity, a pause later at the earliest,
	// last at trustedAt.
	failing             bool
	failedAt, trustedAt time.Time
	pause               time.Duration
	// renewFailed: a try to take the new identity has failed since.
	renewFailed bool
	// trying: a try to write has not returned. There is one at a time, however many
	// connections come and go meanwhile. mend makes the next one after nextTry.
	trying   bool
	nextTry  time.Time
	tryPause time.Duration
	// session is the store's, as last seen, and sessionSince when it was new.
	session      string
	sessionSince time.Time
}

func newStoreGuard(store commandStore) *storeGuard {
	return &storeGuard{store: store, session: store.Identity().SessionID,
		wait: storeCallWait, recordWait: storeRecordWait,
		resumeAfter: storeResumeAfter, resumeMax: storeResumeMax}
}

// call makes one call to the store that waits for the disk, perhaps for ever.
func (g *storeGuard) call(run func()) {
	g.mu.Lock()
	if g.calls == 0 {
		g.progress = time.Now()
	}
	g.calls++
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		g.calls--
		g.progress = time.Now()
		g.mu.Unlock()
		g.noteSession()
	}()
	run()
}

// untilStalled is how long the store may still take to complete a call before
// the disk is taken to be stuck: 0 if it is. Commands that wait for each other's
// writes say nothing about the disk as long as they get their turn.
func (g *storeGuard) untilStalled() time.Duration {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.calls == 0 {
		return g.wait
	}
	return max(0, g.wait-time.Since(g.progress))
}

func (g *storeGuard) isStalled() bool { return g.untilStalled() == 0 }

func (g *storeGuard) isFailing() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.failing
}

// Session is the session to name to the server, "" for none. It never waits.
func (g *storeGuard) Session() string {
	if g == nil {
		return ""
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.failing {
		return ""
	}
	return g.store.Identity().SessionID
}

// preview is Store.Preview. Without a store nothing speaks against a command,
// and nothing vouches for a re-send.
func (g *storeGuard) preview(cmd Command) cmdstore.IntakeDecision {
	switch {
	case g != nil:
		return g.store.Preview(cmd.ID, cmd.Type, cmd.RedeliveryOf)
	case cmd.RedeliveryOf != "":
		return cmdstore.IgnoreDisowned
	default:
		return cmdstore.Run
	}
}

// intake is Store.Intake with a bound on the wait, which a command that is not to
// run is spared: patience is how long this one waits in all, asked again whenever
// that seems used up, and giveUp, which may be nil, ends the wait. NotDurable with an error means that the command is not
// recorded; without a store the error is ErrNoDurableStore. With errStoreStalled
// it may be recorded yet, and late gets the store's decision once there is one.
// The store is asked in any case.
func (g *storeGuard) intake(cmd Command, giveUp <-chan struct{}, patience func() time.Duration, late func(cmdstore.IntakeDecision)) (cmdstore.IntakeDecision, error) {
	switch decision := g.preview(cmd); decision {
	case cmdstore.Run, cmdstore.RunRedelivery, cmdstore.NotDurable:
	default:
		return decision, nil
	}
	if g == nil {
		return cmdstore.NotDurable, cmdstore.ErrNoDurableStore
	}

	var decision cmdstore.IntakeDecision
	var err error
	done := make(chan struct{})
	record := func() {
		defer close(done)
		g.call(func() { decision, _, err = g.store.Intake(cmd.ID, cmd.Type, cmd.RedeliveryOf) })
		g.noteIntake(decision, err)
	}
	start := time.Now()
	if patience() > 0 {
		go record()
	} else {
		g.behind.Add(record)
	}
wait:
	for {
		left := patience() - time.Since(start)
		if left <= 0 {
			break
		}
		look := g.untilStalled()
		if look == 0 {
			g.noteStall()
			look = g.wait
		}
		timer := time.NewTimer(min(left, look))
		select {
		case <-done:
			timer.Stop()
			return decision, err
		case <-giveUp:
			timer.Stop()
			break wait
		case <-timer.C:
		}
	}
	if g.isStalled() {
		g.noteStall()
	}
	select {
	case <-done:
		return decision, err
	default:
	}
	g.mu.Lock()
	if g.unlanded == nil {
		g.unlanded = map[string]struct{}{}
	}
	g.unlanded[cmd.ID] = struct{}{}
	g.mu.Unlock()
	g.lates.Go(func() {
		<-done
		g.mu.Lock()
		delete(g.unlanded, cmd.ID)
		g.mu.Unlock()
		late(decision)
	})
	return cmdstore.NotDurable, errStoreStalled
}

func (g *storeGuard) noteStall() {
	g.noteIntake(cmdstore.NotDurable, fmt.Errorf("%w: %w", cmdstore.ErrNotDurable, errStoreStalled))
}

// noteIntake keeps track of whether the store can record commands.
func (g *storeGuard) noteIntake(decision cmdstore.IntakeDecision, err error) {
	g.mu.Lock()
	was := g.failing
	switch {
	case errors.Is(err, cmdstore.ErrNotDurable):
		now := time.Now()
		if !was {
			if g.trustedAt.IsZero() || now.Sub(g.trustedAt) >= g.resumeMax {
				g.pause = g.resumeAfter
			} else {
				g.pause = min(2*g.pause, g.resumeMax)
			}
		}
		g.failing, g.failedAt = true, now
	case decision != cmdstore.Run && decision != cmdstore.RunRedelivery:
		// Nothing was written, so this says nothing about the disk.
	case g.failing:
		g.tryLocked()
	}
	is := g.failing
	g.mu.Unlock()
	g.report(was, is, err)
}

func (g *storeGuard) report(was, is bool, err error) {
	switch {
	case is && !was:
		log.Error("the command store cannot record commands; until it can, the server is not told a session, and commands run without a record",
			"error", err.Error())
	case was && !is:
		log.Warn("the command store records commands again") // shipped, as its opposite is
	default:
		return
	}
	g.changed()
}

// mend has the store try to write if its last write failed or it is not trusted:
// without a command nothing else shows that the disk works again. It is called
// over and over, and never waits. every is the pause after the first try.
func (g *storeGuard) mend(every time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	switch {
	case !g.failing && !g.store.Degraded():
		g.nextTry, g.tryPause = time.Time{}, 0
	case now.Before(g.nextTry) || !g.tryLocked():
	default:
		g.tryPause = min(max(2*g.tryPause, every), storeRetryMax)
		g.nextTry = now.Add(g.tryPause)
	}
}

// tryLocked starts a try, unless one is under way or it is too soon to trust the
// store again.
func (g *storeGuard) tryLocked() bool {
	if g.trying || g.failing && time.Since(g.failedAt) < g.pause {
		return false
	}
	g.trying = true
	go g.try(g.failing, g.failedAt)
	return true
}

// try has the store write. One that is not trusted (failing, since failedAt) takes
// a new identity, and is trusted again if nothing failed meanwhile.
func (g *storeGuard) try(failing bool, failedAt time.Time) {
	defer func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.trying = false
	}()
	defer observability.Recoverer("heartbeat.storeGuard.try")
	write := g.store.Recover
	if failing {
		write = g.store.Renew
	}
	var err error
	g.call(func() { err = write() })
	if !failing {
		if err != nil {
			log.Debug("the command store still cannot write", "error", err.Error())
		}
		return
	}
	g.mu.Lock()
	again := g.renewFailed
	g.renewFailed = err != nil
	switch {
	case err != nil:
		g.failedAt = time.Now()
	case g.failedAt.Equal(failedAt):
		g.failing, g.trustedAt = false, time.Now()
	}
	is := g.failing
	g.mu.Unlock()
	if err != nil {
		report := log.Warn
		if again {
			report = log.Debug
		}
		report("the command store could not take a new identity; trying again later", "error", err.Error())
	}
	g.report(true, is, err)
}

// noteSession notices that the store has rotated.
func (g *storeGuard) noteSession() {
	current := g.store.Identity().SessionID
	g.mu.Lock()
	rotated := current != g.session
	if rotated {
		g.session, g.sessionSince = current, time.Now()
	}
	g.mu.Unlock()
	if rotated {
		g.changed()
	}
}

// sessionAge is how long the store has had its session, if it took it in this
// process.
func (g *storeGuard) sessionAge() time.Duration {
	g.mu.Lock()
	defer g.mu.Unlock()
	return time.Since(g.sessionSince)
}

func (g *storeGuard) changed() {
	if g.onSession != nil {
		g.onSession()
	}
}

// finish records that id ended and that its result is stored, or that there is
// none to store. It waits for that, but not for ever: a worker that waits for the
// disk runs no other command. Until the record is written, or if it cannot be,
// the stored result, or the server's own, outweighs the report that the command
// was interrupted.
func (g *storeGuard) finish(id string) {
	if g == nil {
		return
	}
	done := make(chan struct{})
	record := func() {
		defer close(done)
		var err error
		g.call(func() { _, err = g.store.Finish(id) })
		if err != nil {
			report := log.Warn
			if g.isFailing() {
				report = log.Debug // said once already: noteIntake
			}
			report("could not record that a command ended", "commandId", id, "error", err.Error())
		}
	}
	g.mu.Lock()
	_, unlanded := g.unlanded[id]
	g.mu.Unlock()
	if unlanded || g.isStalled() { // its own start is not even recorded yet
		g.behind.Add(record)
		return
	}
	go record()
	timer := time.NewTimer(g.wait)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		if g.isStalled() {
			g.noteStall()
		}
	}
}

// acked records that the server has answered for id's result.
func (g *storeGuard) acked(id string) {
	if g == nil {
		return
	}
	var err error
	g.call(func() { err = g.store.Acked(id) })
	if err != nil {
		log.Debug("could not record that a command's result was acknowledged", "commandId", id, "error", err.Error())
	}
}

// close gives the store up. It waits, but not for ever.
func (g *storeGuard) close() {
	if g == nil {
		return
	}
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		_ = g.store.Close()
	}()
	select {
	case <-closed:
	case <-time.After(storeCloseWait):
		log.Warn("the command store has not closed yet; it is freed when the process ends")
	}
}

// openCommandStore opens the store that belongs to outbox, beside it, or returns
// nil: the agent then works as it did without one. olderRecords lists what a new
// store takes over. agentChanged is called when the store found there belonged to
// another agent id, before this returns. inUse reports that another process has
// the store.
func openCommandStore(outbox *resultOutbox, wait time.Duration, olderRecords func() []cmdstore.ImportEntry, agentChanged func()) (guard *storeGuard, inUse bool) {
	if !outbox.durable { // a result could not be kept there either
		log.Warn("no command store: this machine has no durable private directory for it; commands run without a durable record")
		return nil, false
	}
	type opened struct {
		store  *cmdstore.Store
		report cmdstore.OpenReport
		err    error
	}
	done := make(chan opened, 1)
	go func() {
		for patience := time.Now().Add(storeInUseWait); ; time.Sleep(50 * time.Millisecond) {
			store, report, err := cmdstore.Open(filepath.Dir(outbox.dir), outbox.agentID, cmdstore.Options{Import: olderRecords})
			if !errors.Is(err, cmdstore.ErrInUse) || time.Now().After(patience) {
				done <- opened{store, report, err}
				return
			}
		}
	}()
	select {
	case o := <-done:
		if o.err != nil {
			log.Warn("no command store; commands run without a durable record until the agent restarts", "error", o.err.Error())
			return nil, errors.Is(o.err, cmdstore.ErrInUse)
		}
		log.Info("command store open", "created", o.report.Created, "imported", o.report.Imported,
			"damagedMovedAside", o.report.DamagedMovedAside, "agentChanged", o.report.AgentChanged,
			"tornTail", o.report.TornTailTruncated, "rotated", o.report.Rotated)
		if o.report.TornTailTruncated {
			log.Warn("the end of the command store's log could not be read; it goes on under a new identity")
		}
		if o.report.AgentChanged {
			agentChanged()
		}
		return newStoreGuard(o.store), false
	case <-time.After(wait):
		log.Warn("the command store did not open in time; commands run without a durable record until the agent restarts", "waited", wait.String())
		go func() {
			o := <-done
			if o.err != nil {
				log.Warn("the command store could not be opened after all", "error", o.err.Error())
				return
			}
			// No session of it was ever named, so nothing has to be kept. Let go,
			// so that the next process can have it.
			_ = o.store.Close()
		}()
		return nil, false
	}
}
