package heartbeat

import (
	"errors"
	"strings"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/observability"
	"github.com/breeze-rmm/agent/internal/offload"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// Command reconcile, the agent's half (#14621, spec §5). On each connection the
// server asks what became of commands it handed over and has no result for. The
// agent answers from what it recorded and never runs anything for it. Its one
// answer with a consequence is never_accepted: the server then sends the command
// once more, or fails it. So before the agent says that, it gives the command up
// for good, on disk: from then on only the re-send bound to that request runs it.
//
// A doubt is always "indeterminate": the command then ends at its deadline, as
// without reconcile.

// reconcileAnswerWait is how long an answer may take from the arrival of its
// request. The server drops one that arrives after ReconcileAnswerTTL, and a
// command given up in such an answer is given up for nothing.
const reconcileAnswerWait = 20 * time.Second

// reconcileAnswers does the agent's work on requests, off the read pump. The zero
// value is ready.
type reconcileAnswers struct {
	// requests answers one at a time. replays sends what they are owed after it.
	requests, replays offload.Queue
	// hanging: a command is being given up and the disk does not answer.
	hanging atomic.Bool
	// waitFor overrides reconcileAnswerWait in tests.
	waitFor time.Duration
	// recovering: a try whether the store can write again has not returned. There
	// is one at a time, however many connections come and go meanwhile.
	recovering atomic.Bool
	// lookEvery overrides storeLookEvery in tests.
	lookEvery time.Duration
}

// sayHello offers reconcile on a connection whose server offers it. The read pump
// waits for it.
func (h *Heartbeat) sayHello(conn *websocket.ReconcileConn) {
	guard := h.commandJournal.guard()
	session := guard.Session()
	if session == "" {
		log.Debug("not offering command reconcile: no command store that can vouch for a command")
		return
	}
	identity := guard.store.Identity()
	if identity.SessionID != conn.Session() {
		// The server notes what it hands over on this connection under the session
		// that opened it. The client is about to reconnect.
		log.Info("not offering command reconcile: the agent session has just changed")
		return
	}
	hello := helloOf(identity, guard.store.Degraded())
	if err := conn.SendHello(hello); err != nil {
		log.Warn("could not offer command reconcile", "error", err.Error())
		return
	}
	if hello.Degraded {
		log.Warn("the command store cannot write; the server asks nothing on this connection until it can")
		go h.helloOnceRecovered(conn)
	}
}

func helloOf(identity cmdstore.Identity, degraded bool) websocket.ReconcileHello {
	return websocket.ReconcileHello{StoreID: identity.StoreID, SessionID: identity.SessionID,
		Lineage: identity.Lineage, Degraded: degraded}
}

const (
	// storeLookEvery is how often an agent that said a degraded hello looks whether
	// its store can write by now.
	storeLookEvery = 10 * time.Second
	// storeRetryMax bounds the pause between two tries to write. The first comes
	// with the first look, and the pause doubles.
	storeRetryMax = 10 * time.Minute
)

// helloOnceRecovered says hello again on a connection whose hello was degraded,
// once the store can write (#15086). The server asks nothing before that, and a
// reconnect only to say so would cost far more. It returns when that is said, or
// the connection is over.
func (h *Heartbeat) helloOnceRecovered(conn *websocket.ReconcileConn) {
	defer observability.Recoverer("heartbeat.helloOnceRecovered")
	every := h.reconciles.lookEvery
	if every == 0 {
		every = storeLookEvery
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	guard := h.commandJournal.guard()
	pause, nextTry := every, time.Now()
	for {
		select {
		case <-conn.Ended():
			return
		case <-h.stopChan:
			return
		case <-ticker.C:
		}
		if guard.store.Degraded() {
			if !time.Now().Before(nextTry) {
				h.reconciles.tryStore(guard)
				nextTry, pause = time.Now().Add(pause), min(2*pause, storeRetryMax)
			}
			continue
		}
		identity := guard.store.Identity()
		if identity.SessionID != conn.Session() {
			return // the reconnect that announces it says hello
		}
		if guard.Session() == "" {
			continue // it can write, and is not trusted to go on doing so yet
		}
		switch err := conn.SendHello(helloOf(identity, false)); {
		case err == nil:
			log.Info("the command store can write again; offered command reconcile anew")
			return
		case errors.Is(err, websocket.ErrReconcileConnOver):
			return
		default:
			log.Debug("could not offer command reconcile anew yet", "error", err.Error())
		}
	}
}

// tryStore has the store try to write, unless an earlier try still waits for the
// disk. It does not wait itself.
func (r *reconcileAnswers) tryStore(guard *storeGuard) {
	if !r.recovering.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer r.recovering.Store(false)
		defer observability.Recoverer("heartbeat.tryStore")
		var err error
		guard.call(func() { err = guard.store.Recover() })
		if err != nil {
			log.Debug("the command store still cannot write", "error", err.Error())
		}
	}()
}

// onReconcileRequest runs on the read pump.
func (h *Heartbeat) onReconcileRequest(conn *websocket.ReconcileConn, req websocket.ReconcileRequest) {
	wait := h.reconciles.waitFor
	if wait == 0 {
		wait = reconcileAnswerWait
	}
	deadline := time.Now().Add(wait)
	// A server sends at most this many in a window, and each is answered or given
	// up long before the next window's arrive. More of them wait only if the disk
	// has held up those of earlier connections, which nobody waits for any more, or
	// if the server does not keep to its limit.
	if h.reconciles.requests.Len() >= websocket.ReconcileRequestsPerWindow {
		log.Warn("not answering a reconcile request: earlier ones still wait for the disk")
		return
	}
	h.reconciles.requests.Add(func() { h.answerReconcile(conn, req, deadline) })
}

func (h *Heartbeat) answerReconcile(conn *websocket.ReconcileConn, req websocket.ReconcileRequest, deadline time.Time) {
	answer := websocket.ReconcileAnswer{RequestID: req.RequestID, StoreID: conn.StoreID(),
		Answers: make([]websocket.ReconcileAnswerItem, 0, len(req.Commands))}
	answered := make(map[string]bool, len(req.Commands))
	counts := make(map[websocket.ReconcileState]int)
	var owed []string
	var kept int // could have been given up, but for keptWhy
	var keptWhy error
	for _, item := range req.Commands {
		id := strings.ToLower(item.ID)
		if answered[id] {
			continue // the server refuses a frame that names an id twice
		}
		answered[id] = true
		select {
		case <-conn.Ended():
			log.Info("not answering a reconcile request: its connection is over", "requestId", req.RequestID,
				"givenUp", counts[websocket.ReconcileNeverAccepted])
			return
		default:
		}
		// The server hands commands over by their id in lower case, and that is how
		// their results are stored.
		state, err := h.reconcileState(id, item.Type, req.RequestID, conn.StoreID(), deadline)
		if err != nil {
			if kept++; keptWhy == nil {
				keptWhy = err
			}
		}
		if state == websocket.ReconcileFinished && h.hasStoredResult(id) {
			owed = append(owed, id)
		}
		counts[state]++
		answer.Answers = append(answer.Answers, websocket.ReconcileAnswerItem{ID: item.ID, State: state})
	}
	if keptWhy != nil {
		log.Warn("could not say of some commands that they never arrived; they end at their deadlines",
			"requestId", req.RequestID, "commands", kept, "firstError", keptWhy.Error())
	}
	if err := conn.SendAnswer(answer); err != nil {
		log.Warn("a reconcile answer was not sent", "requestId", req.RequestID, "error", err.Error(), "givenUp", counts[websocket.ReconcileNeverAccepted])
		return
	}
	log.Info("answered a reconcile request", "requestId", req.RequestID,
		"running", counts[websocket.ReconcileRunning], "finished", counts[websocket.ReconcileFinished],
		"neverAccepted", counts[websocket.ReconcileNeverAccepted], "indeterminate", counts[websocket.ReconcileIndeterminate])
	if len(owed) > 0 {
		h.reconciles.replays.Add(func() { h.replayOwed(conn, owed) })
	}
}

// reconcileState is the answer for one command (spec §5.2). The error, with
// "indeterminate", is why a command that is not known here was not given up.
func (h *Heartbeat) reconcileState(id, typ, requestID, storeID string, deadline time.Time) (websocket.ReconcileState, error) {
	guard := h.commandJournal.guard()
	if !journalable(Command{ID: id, Type: typ}) {
		return websocket.ReconcileIndeterminate, nil
	}
	if state, known := h.recordedState(guard, id, typ); known {
		return state, nil
	}
	if h.handled.knows(id) {
		// It ran without a record, was refused, or is about to be decided on. Its
		// result says which.
		return websocket.ReconcileIndeterminate, nil
	}
	if isLifecycleCommand(typ) {
		// Such a command does not need a record to run, so none proves nothing.
		return websocket.ReconcileIndeterminate, nil
	}
	switch err := h.reconciles.disown(guard, id, requestID, storeID, deadline); {
	case errors.Is(err, cmdstore.ErrAlreadyRecorded):
		// It arrived just now, or was given up for an earlier request.
		if state, known := h.recordedState(guard, id, typ); known {
			return state, nil
		}
		return websocket.ReconcileIndeterminate, nil
	case err != nil:
		log.Debug("a command could not be given up", "commandId", id, "error", err.Error())
		return websocket.ReconcileIndeterminate, err
	}
	// The original can have arrived in the meantime and be run without a record. In
	// one step with what lets it through: it is one or the other.
	if !h.handled.giveUp(id) {
		return websocket.ReconcileIndeterminate, nil
	}
	return websocket.ReconcileNeverAccepted, nil
}

// recordedState is the answer for a command that is on record here.
func (h *Heartbeat) recordedState(guard *storeGuard, id, typ string) (state websocket.ReconcileState, known bool) {
	entry, listed := guard.store.Lookup(id)
	switch {
	case !listed || entry.State == cmdstore.StateDisowned:
		if h.hasStoredResult(id) {
			return websocket.ReconcileFinished, true
		}
		return "", false
	case entry.Type != typ:
		return websocket.ReconcileIndeterminate, true
	case entry.State == cmdstore.StateAccepted:
		return websocket.ReconcileRunning, true
	default:
		return websocket.ReconcileFinished, true
	}
}

var (
	errCannotVouch  = errors.New("the command store cannot vouch for what it does not list")
	errStoreChanged = errors.New("the command store has another identity than the server was told")
	errAnswerDue    = errors.New("there is no time left to give a command up")
)

// disown has the store give a command up for this request, under the identity the
// server was told. nil means that this is on disk. It waits for that until the
// deadline. A write that is given up on may still land; the command then ends at
// its deadline, because nobody was told.
func (r *reconcileAnswers) disown(guard *storeGuard, id, requestID, storeID string, deadline time.Time) error {
	left := time.Until(deadline)
	switch {
	case guard.Session() == "" || guard.store.Degraded() || guard.isStalled() || r.hanging.Load():
		return errCannotVouch
	case guard.store.Identity().StoreID != storeID:
		return errStoreChanged
	case left <= 0:
		return errAnswerDue
	}
	var identity cmdstore.Identity
	var err error
	done := make(chan struct{})
	r.hanging.Store(true)
	go func() {
		defer close(done)
		defer r.hanging.Store(false)
		guard.call(func() { identity, err = guard.store.Disown(id, requestID) })
	}()
	timer := time.NewTimer(left)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		return errAnswerDue
	}
	if err == nil && identity.StoreID != storeID {
		return errStoreChanged
	}
	return err
}

// replayOwed sends the stored results of commands that were answered "finished".
// The replay that a connect starts sends every stored result, and a result whose
// command ends on this connection is sent then. So this goes after the one, and
// leaves out what still waits for its acknowledgement. Together they keep to one
// pace.
func (h *Heartbeat) replayOwed(conn *websocket.ReconcileConn, ids []string) {
	select {
	case <-h.replays.Flushed():
	case <-conn.Ended():
		return
	case <-h.stopChan:
		return
	}
	h.resultOutbox.ReplayOnly(ids, func(r websocket.CommandResult) error {
		select {
		case <-conn.Ended():
			return errReplayStopped // the next connection starts with a replay
		default:
			return h.wsClient.ReplayResult(r)
		}
	}, newReplayPacer(conn.Ended(), h.stopChan))
}
