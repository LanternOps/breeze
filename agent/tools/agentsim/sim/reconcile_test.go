package sim

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/httputil"
	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

// reconcileOf is the report section, empty instead of absent.
func reconcileOf(rec *Recorder) ReconcileReport {
	if r := rec.reconcileReport(); r != nil {
		return *r
	}
	return ReconcileReport{}
}

// holdable is a channel to hold requests on. It is released at the latest when
// the test ends, or the fake server's Close would wait for them for ever. Call
// it after newFakeAPI: cleanups run last in, first out.
func holdable(t *testing.T) (hold chan struct{}, release func()) {
	hold = make(chan struct{})
	release = sync.OnceFunc(func() { close(hold) })
	t.Cleanup(release)
	return hold, release
}

func TestSessionHeaderOnUpgradeAndHeartbeat(t *testing.T) {
	f := newFakeAPI(t)
	a, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return len(f.sessions(id.AgentID, "ws")) == 1 && len(f.sessions(id.AgentID, "http")) >= 1 },
		"no session on the upgrade or the heartbeat")
	first := a.store.session()
	for _, via := range []string{"ws", "http"} {
		if got := f.sessions(id.AgentID, via); !slices.Equal(slices.Compact(got), []string{first}) {
			t.Fatalf("%s announced %v, want %s", via, got, first)
		}
	}
	a.restart(false)
	second := a.store.session()
	eventually(t, 2*time.Second, func() bool {
		ws, http := f.sessions(id.AgentID, "ws"), f.sessions(id.AgentID, "http")
		return second != first && ws[len(ws)-1] == second && http[len(http)-1] == second
	}, "the restarted agent did not announce its new session")
}

func TestHelloOnlyWhenCapabilityAdvertised(t *testing.T) {
	t.Run("old server", func(t *testing.T) {
		f := newFakeAPI(t)
		f.setCapabilities("terminal_output_base64")
		_, id, rec, _ := runAgent(t, f, nil)
		eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
		if err := f.pushWS(id.AgentID, idA); err != nil {
			t.Fatal(err)
		}
		eventually(t, 2*time.Second, func() bool { return f.result(idA) != "" }, "no result")
		if n := f.frameCount(agentws.ReconcileHelloType); n != 0 {
			t.Fatalf("%d hellos to a server that did not ask: it answers INVALID_MESSAGE", n)
		}
		// A request it had no reason to expect gets no answer either.
		_ = f.push(id.AgentID, ask(reqA, idA))
		time.Sleep(100 * ms)
		if n := f.frameCount(agentws.ReconcileAnswerType); n != 0 || reconcileOf(rec).Hellos != 0 {
			t.Fatalf("%d answers without a hello", n)
		}
	})
	t.Run("advertised", func(t *testing.T) {
		f := newFakeAPI(t)
		f.setCapabilities(agentws.CommandReconcileCapability)
		a, id, _, _ := runAgent(t, f, nil)
		eventually(t, 2*time.Second, func() bool { return f.lastHello(id.AgentID) != nil }, "no hello")
		h := f.lastHello(id.AgentID)
		if h.SessionID != a.store.session() || !slices.Contains(h.Lineage, h.SessionID) || h.Protocol != agentws.ReconcileProtocol || h.Degraded {
			t.Fatalf("hello %+v", h)
		}
		if ws := f.sessions(id.AgentID, "ws"); ws[len(ws)-1] != h.SessionID {
			t.Fatalf("the hello names session %s, the upgrade %v", h.SessionID, ws)
		}
	})
}

// A result the server never recorded comes back on every connect until the
// server acknowledges it, and never after.
func TestReplayUntilAck(t *testing.T) {
	f := newFakeAPI(t)
	f.setRefuseREST(503)
	f.setSwallowResults(3) // the first send and the replays of two connects vanish
	_, id, rec, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	for sends := 1; sends <= 4; sends++ {
		eventually(t, 2*time.Second, func() bool { return f.resultFrameCount(idA) == sends }, "the result was not sent again after a reconnect")
		if sends < 4 {
			f.dropSockets()
			eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no reconnect")
		}
	}
	eventually(t, time.Second, func() bool { return f.result(idA) == "ws" }, "not recorded")
	time.Sleep(50 * ms) // the ack has landed
	f.dropSockets()
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no reconnect")
	time.Sleep(150 * ms)
	if n := f.resultFrameCount(idA); n != 4 {
		t.Fatalf("%d sends, want 4: an acknowledged result was sent again", n)
	}
	r := reconcileOf(rec)
	if r.ResultReplays != 3 || r.ReconnectToResolutionMs.Count != 1 {
		t.Fatalf("replays %d, resolved %d, want 3 and 1", r.ResultReplays, r.ReconnectToResolutionMs.Count)
	}
	if _, e := rec.Ledger().Counts(idA); e != 1 {
		t.Fatalf("executions %d", e)
	}
}

// The agent also posts a socket-delivered result over REST, and either
// acknowledgement settles it.
func TestSocketResultIsAlsoPostedOverREST(t *testing.T) {
	f := newFakeAPI(t)
	f.setSwallowResults(-1) // nothing sent on the socket is ever recorded
	a, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return f.result(idA) == "http" && a.store.result(idA) == nil }, "no REST copy, or it did not settle the result")
}

// One result per interval however often results are added, and each one once.
func TestReplayIsPaced(t *testing.T) {
	cfg := DefaultConfig()
	a := NewAgent(&cfg, newTestRecorder(), Identity{DeviceID: dev}, nil) // no socket: only the pace is under test
	for range 6 {
		id := newID()
		a.store.intake(a.store.session(), command(id))
		a.store.finish(completed(id))
	}
	r := &resultReplay{s: a.ws.(*wsSession), stop: make(chan struct{})}
	ids := a.store.unacknowledged()
	start := time.Now()
	r.add(ids[:3])
	r.add(ids[3:])
	a.inflight.Wait()
	if took := time.Since(start); took < 6*replayInterval {
		t.Fatalf("6 results in %s, want one per %s", took, replayInterval)
	}
	if got := replayPause(2 * replayBytesPerSecond); got != 2*time.Second {
		t.Fatalf("a 2 MiB result waits %s, want 2 s", got)
	}

	waiting := &resultReplay{s: r.s, running: true} // so that nothing leaves the queue
	waiting.add(ids[:3])
	waiting.add(ids)
	if !slices.Equal(waiting.queue, ids) {
		t.Fatalf("queue %v, want each of %v once", waiting.queue, ids)
	}
}

// A second delivery of a command whose result is still owed is answered with
// that result, at once.
func TestDuplicateDeliveryIsAnsweredWithTheStoredResult(t *testing.T) {
	f := newFakeAPI(t)
	f.setRefuseREST(503)
	f.setSwallowResults(1)
	_, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	for frames := 1; frames <= 2; frames++ {
		if err := f.pushWS(id.AgentID, idA); err != nil {
			t.Fatal(err)
		}
		eventually(t, 2*time.Second, func() bool { return f.resultFrameCount(idA) == frames }, "not answered")
	}
	eventually(t, time.Second, func() bool { return f.result(idA) == "ws" }, "not recorded")
}

// The upgrade was asked for by a process that was then killed: the server must
// not end up with a live connection for its session.
func TestSocketDialledByAKilledProcessIsNotUsed(t *testing.T) {
	f := newFakeAPI(t)
	hold, release := holdable(t)
	f.setHoldUpgrade(hold)
	a, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.count(RouteWSUpgrade) == 1 }, "no upgrade")
	a.restart(false)
	f.setHoldUpgrade(nil)
	release()
	eventually(t, 2*time.Second, func() bool {
		ws := f.sessions(id.AgentID, "ws")
		return len(ws) == 2 && ws[1] == a.store.session()
	}, "the new process did not dial for itself")
}

// What a killed process was still sending dies with it: a result lost with its
// store must not arrive afterwards and hide the loss.
func TestResultOfAKilledProcessIsNotSentLater(t *testing.T) {
	f := newFakeAPI(t)
	f.setRefuseREST(503)
	f.setSwallowResults(-1)
	a, id, _, _ := runAgent(t, f, func(c *Config) {
		c.Retry = httputil.RetryConfig{MaxRetries: 5, InitialDelay: 200 * ms, MaxDelay: 200 * ms, BackoffFactor: 1}
	})
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return f.count(RouteCommandResult) == 1 }, "no REST submit")
	a.restart(true)
	f.setRefuseREST(0)
	time.Sleep(600 * ms)
	if f.result(idA) != "" {
		t.Fatal("a process that no longer exists delivered a result")
	}
}

// A stored result refused with RESULT_PROCESSING_FAILED: three resubmissions
// per connection, then it waits for the next one.
func TestStoredResultIsResubmittedAndThenWaitsForTheNextConnect(t *testing.T) {
	f := newFakeAPI(t)
	f.setRefuseREST(503)
	f.setFailResults(-1)
	_, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, func() bool { return f.resultFrameCount(idA) == 4 }, "want the send and three resubmissions")
	time.Sleep(200 * ms)
	if n := f.resultFrameCount(idA); n != 4 {
		t.Fatalf("%d sends on one connection, want 4", n)
	}
	f.setFailResults(0)
	f.dropSockets()
	eventually(t, 2*time.Second, func() bool { return f.resultFrameCount(idA) == 5 }, "not sent again on the next connect")
}

func TestResultAcknowledgedOverRESTIsNotResubmitted(t *testing.T) {
	f := newFakeAPI(t)
	f.setFailResults(-1)                                                   // refused on the socket, accepted over REST
	a, id, _, _ := runAgent(t, f, func(c *Config) { c.wsPaceScale = 0.1 }) // the first resubmission after 375 to 625 ms
	eventually(t, 3*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	eventually(t, time.Second, func() bool { return a.store.result(idA) == nil && f.resultFrameCount(idA) == 1 }, "not acknowledged over REST")
	time.Sleep(900 * ms)
	if n := f.resultFrameCount(idA); n != 1 {
		t.Fatalf("%d sends, want 1", n)
	}
}

// INVALID_MESSAGE: the server will never take these bytes. They are not sent
// again, and the command is lost.
func TestStoredResultRejectedAsInvalidIsNotReplayed(t *testing.T) {
	f := newFakeAPI(t)
	f.setRefuseREST(400)
	f.setFailCode(invalidMessageCode)
	f.setFailResults(-1)
	a, id, rec, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return f.resultFrameCount(idA) == 1 && a.store.result(idA) == nil }, "not rejected")
	f.dropSockets()
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no reconnect")
	time.Sleep(150 * ms)
	if n := f.resultFrameCount(idA); n != 1 {
		t.Fatalf("%d sends, want 1", n)
	}
	rec.Ledger().SetRow(idA, timedOutRow())
	if got := rec.Ledger().Report().Losses.ResultLost; got != 1 {
		t.Fatalf("result lost %d, want 1", got)
	}
}

// Only the API's own 404, and only for a command from a heartbeat, says the
// command is gone.
func TestOnlyTheServersOwnNotFoundSettlesAResult(t *testing.T) {
	for name, c := range map[string]struct {
		via, body string
		settled   bool
	}{
		"heartbeat, the API":   {"http", "Command not found", true},
		"heartbeat, a proxy":   {"http", "no route", false},
		"websocket, no row id": {"ws", "Command not found", false},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakeAPI(t)
			f.setRefuseREST(404)
			f.setRefusal(c.body)
			f.setSwallowResults(-1)
			a, id, _, _ := runAgent(t, f, nil)
			eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
			if c.via == "http" {
				f.queueHeartbeatCommand(id.AgentID, idA)
			} else if err := f.pushWS(id.AgentID, idA); err != nil {
				t.Fatal(err)
			}
			eventually(t, 2*time.Second, func() bool { return f.count(RouteCommandResult) == 1 }, "no REST submit")
			time.Sleep(100 * ms)
			if settled := a.store.result(idA) == nil; settled != c.settled {
				t.Fatalf("settled %v, want %v", settled, c.settled)
			}
		})
	}
}

func TestModelSurvivesSocketDrop(t *testing.T) {
	f := newFakeAPI(t)
	a, id, rec, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return f.result(idA) != "" }, "no result")
	before := a.store.hello()
	f.dropSockets()
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no reconnect")
	if after := a.store.hello(); after.SessionID != before.SessionID || after.StoreID != before.StoreID {
		t.Fatalf("a dropped socket changed the store: %+v after %+v", after, before)
	}
	for range 2 {
		_ = f.pushWS(id.AgentID, idA)
	}
	eventually(t, 2*time.Second, func() bool { d, _ := rec.Ledger().Counts(idA); return d == 3 }, "not delivered again")
	time.Sleep(50 * ms)
	if _, e := rec.Ledger().Counts(idA); e != 1 {
		t.Fatalf("executions %d, want 1", e)
	}
}

// The heartbeat was sent by a process that has since been killed, so its
// response, with the commands in it, reaches nobody.
func TestHeartbeatResponseOfAKilledProcessIsNotDelivered(t *testing.T) {
	f := newFakeAPI(t)
	hold, release := holdable(t)
	a, id, rec, _ := runAgent(t, f, func(c *Config) { c.WSEnabled = false })
	eventually(t, 2*time.Second, func() bool { return f.count(RouteHeartbeat) >= 1 }, "no heartbeat")
	f.setHoldHeartbeat(hold)
	seen := f.count(RouteHeartbeat)
	eventually(t, 2*time.Second, func() bool { return f.count(RouteHeartbeat) > seen }, "no heartbeat to hold")
	f.queueHeartbeatCommand(id.AgentID, idA)
	time.Sleep(20 * ms) // it is past the fake's hold check
	a.restart(false)
	f.setHoldHeartbeat(nil)
	release()
	eventually(t, 2*time.Second, func() bool { return rec.Ledger().has(idA) }, "the lost command is not in the ledger")
	time.Sleep(150 * ms)
	if d, e := rec.Ledger().Counts(idA); d != 0 || e != 0 || a.store.commands[idA] != nil {
		t.Fatalf("a dead process took a command: deliveries %d executions %d", d, e)
	}
	rec.Ledger().SetRow(idA, timedOutRow())
	if got := rec.Ledger().Report().Losses.NeverAccepted; got != 1 {
		t.Fatalf("never accepted %d, want 1", got)
	}
}

// Held results at the end of a run: only one the run cannot have given time to
// arrive is the run's fault.
func TestOnlyAResultFinishedAsTheRunEndedIsCutOff(t *testing.T) {
	cfg := DefaultConfig()
	rec := newTestRecorder()
	a := NewAgent(&cfg, rec, Identity{DeviceID: dev}, nil)
	for _, id := range []string{idA, idB} {
		a.enqueue(command(id), "ws", a.store.session())
		a.store.finish(completed(id))
		rec.Ledger().ResultStored(id, "completed", "")
		rec.Ledger().SetRow(id, timedOutRow())
	}
	a.store.commands[idA].readyAt = time.Now().Add(-runEndGrace - time.Second)
	a.store.openAtReconnect(time.Now())
	a.settle(time.Now())
	if n := reconcileOf(rec).UnresolvedAtRunEnd; n != 2 {
		t.Fatalf("unresolved %d, want 2", n)
	}
	r := rec.Ledger().Report()
	if r.Rows.CutOffByRunEnd != 1 || r.Rows.HeldAtRunEnd != 1 || r.Losses.ResultLost != 1 {
		t.Fatalf("rows %+v losses %+v", r.Rows, r.Losses)
	}
}

func TestFullQueueAnswersWithAFailure(t *testing.T) {
	f := newFakeAPI(t)
	a, id, rec, _ := runAgent(t, f, func(c *Config) { c.CommandDelay = time.Minute })
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	for range cap(a.commands) + 1 { // one runs, the rest fill the queue
		if err := f.pushWS(id.AgentID, newID()); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, 2*time.Second, func() bool { return len(a.commands) == cap(a.commands) }, "queue not full")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return f.resultStatusOf(idA) == "failed" }, "a refused command got no answer")
	_ = f.pushWS(id.AgentID, idA)
	eventually(t, 2*time.Second, func() bool { d, _ := rec.Ledger().Counts(idA); return d == 2 }, "not delivered again")
	if _, e := rec.Ledger().Counts(idA); e != 0 {
		t.Fatal("a refused command ran")
	}
	a.store.answer(a.store.session(), ask(reqA, idB))
	a.enqueue(agentws.Command{ID: idB, Type: script, RedeliveryOf: reqA}, "ws", a.store.session())
	rec.mu.Lock()
	defer rec.mu.Unlock()
	if rec.resendsRun != 0 || rec.resendsNotRun != 1 {
		t.Fatalf("a refused re-send: run %d, not run %d", rec.resendsRun, rec.resendsNotRun)
	}
}

// The commander stops LedgerDrain before the end, so the last commands can
// finish; the default gives way in a short run.
func TestCommanderDrain(t *testing.T) {
	for name, c := range map[string]struct{ drain, run, want time.Duration }{
		"the default":                    {defaultLedgerDrain, time.Hour, defaultLedgerDrain},
		"the default is at most a tenth": {defaultLedgerDrain, time.Minute, 6 * time.Second},
		"as configured":                  {5 * time.Minute, 20 * time.Minute, 5 * time.Minute},
	} {
		if got := (Config{LedgerDrain: c.drain, Duration: c.run}).commanderDrain(); got != c.want {
			t.Errorf("%s: %s, want %s", name, got, c.want)
		}
	}
}

func TestCommanderStopsBeforeTheRunEnds(t *testing.T) {
	f := newFakeAPI(t)
	cfg := runnerConfig(f, t.TempDir())
	cfg.Duration, cfg.LedgerDrain = 5*time.Second, 3*time.Second
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	// Loose: a slow machine handles a dispatch well after it was sent.
	if quiet := rep.StartedAt.Add(cfg.Duration).Sub(f.lastDispatchAt()); rep.Commands.Dispatched == 0 || quiet < time.Second {
		t.Fatalf("%d commands, the last one %s before the end of the run", rep.Commands.Dispatched, quiet)
	}
}

// The ledger against a whole exchange, with a server that follows the spec and
// with servers that do not. The second kind is what a gate must catch.
func TestLedgerVerdictOfAWholeExchange(t *testing.T) {
	type verdict struct {
		conclusive      bool
		lost            uint64
		duplicates      uint64
		neverAccepted   uint64
		resultLost      uint64
		uncertain       uint64
		notReceived     uint64
		cutOff          uint64
		resendsRun      uint64
		answeredAtLeast agentws.ReconcileState
	}
	for name, c := range map[string]struct {
		faults Faults
		server func(*reconciler)
		want   verdict
	}{
		"nothing goes wrong":        {want: verdict{conclusive: true}},
		"the command frame is lost": {faults: Faults{DropCommand: 1}, want: verdict{conclusive: true, resendsRun: 1, answeredAtLeast: agentws.ReconcileNeverAccepted}},
		"the result is lost in transit": {server: func(r *reconciler) { r.f.setSwallowResults(1); r.f.setRefuseREST(503) },
			want: verdict{conclusive: true, answeredAtLeast: agentws.ReconcileFinished}},
		"the agent restarts while running it":    {faults: Faults{Kill: 1}, want: verdict{conclusive: true}},
		"the agent is reinstalled while running": {faults: Faults{Reinstall: 1}, want: verdict{conclusive: true, uncertain: 1, answeredAtLeast: agentws.ReconcileNeverAccepted}},
		"the frame is lost for a fail-fast type": {faults: Faults{DropCommand: 1}, server: func(r *reconciler) { r.failFast = true },
			want: verdict{conclusive: true, notReceived: 1, answeredAtLeast: agentws.ReconcileNeverAccepted}},

		"a server that never asks": {faults: Faults{DropCommand: 1}, server: func(r *reconciler) { r.silent = true },
			want: verdict{conclusive: true, lost: 1, neverAccepted: 1}},
		// The agent disowns the id for a request whose answer cannot be believed
		// yet, and may not say never_accepted to a later one.
		"a server that asks too early": {faults: Faults{DropCommand: 1}, server: func(r *reconciler) { r.hasty, r.window = true, time.Minute },
			want: verdict{conclusive: true, lost: 1, neverAccepted: 1, answeredAtLeast: agentws.ReconcileIndeterminate}},
		"a server that believes a new store": {faults: Faults{Reinstall: 1}, server: func(r *reconciler) { r.credulous = true },
			want: verdict{conclusive: true, duplicates: 1, uncertain: 1, resendsRun: 1, answeredAtLeast: agentws.ReconcileNeverAccepted}},
		"a server that fails a new store's command as not received": {faults: Faults{Reinstall: 1}, server: func(r *reconciler) { r.credulous, r.failFast = true, true },
			want: verdict{notReceived: 1, answeredAtLeast: agentws.ReconcileNeverAccepted}},
		"a server that acknowledges what it did not record": {server: func(r *reconciler) { r.f.setAckOnly(true) },
			want: verdict{conclusive: true, lost: 1, resultLost: 1}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := newFakeAPI(t)
			r := newReconciler(f)
			if c.server != nil {
				c.server(r)
			}
			_, id, rec, cancel := runAgent(t, f, func(cfg *Config) { cfg.Faults = c.faults })
			eventually(t, 2*time.Second, func() bool { return f.lastHello(id.AgentID) != nil }, "no hello")
			if err := f.pushWS(id.AgentID, newID()); err != nil {
				t.Fatal(err)
			}
			time.Sleep(2 * time.Second) // several asks, and any second run
			cancel()
			eventually(t, 2*time.Second, func() bool { rec.mu.Lock(); defer rec.mu.Unlock(); return rec.store.Agents == 1 }, "the agent did not stop")
			f.setUnansweredRow("failed", true) // the server's timeout
			completedRow(rec.Ledger())         // a run that delivers nothing is never conclusive
			joinRows(t, f, rec)

			l := rec.Ledger().Report()
			rr := *BuildReport(rec, validConfig(), time.Now(), 1, nil).Reconcile
			if rr.FailFast != l.Rows.NotReceived {
				t.Fatalf("failFast %d, not received %d", rr.FailFast, l.Rows.NotReceived)
			}
			got := verdict{conclusive: l.Conclusive, duplicates: l.DuplicateExecutions, neverAccepted: l.Losses.NeverAccepted, resultLost: l.Losses.ResultLost,
				uncertain: l.Losses.Uncertain, notReceived: l.Rows.NotReceived, cutOff: l.Rows.CutOffByRunEnd, resendsRun: rr.Resends.Run, answeredAtLeast: c.want.answeredAtLeast}
			if l.LostCommands != nil {
				got.lost = *l.LostCommands
			}
			if got != c.want {
				t.Fatalf("verdict %+v\nwant    %+v\nledger %+v rows %+v losses %+v\nreconcile %+v", got, c.want, l, l.Rows, l.Losses, rr)
			}
			if s := c.want.answeredAtLeast; s != "" && rr.Answers[string(s)] == 0 {
				t.Fatalf("no %q among the answers %v", s, rr.Answers)
			}
		})
	}
}

// A command lost before a reconnect counts from that reconnect, although the
// store first lists it when the server asks. One lost later does not.
func TestResolutionCountsACommandTheStoreNeverListed(t *testing.T) {
	for name, queuedBefore := range map[string]bool{"lost before the reconnect": true, "lost after it": false} {
		t.Run(name, func(t *testing.T) {
			f := newFakeAPI(t)
			newReconciler(f)
			_, id, rec, _ := runAgent(t, f, func(c *Config) { c.Faults.DropCommand = 1 })
			eventually(t, 2*time.Second, func() bool { return f.lastHello(id.AgentID) != nil }, "no hello")
			push := func() {
				rec.Ledger().Dispatched(idA, id.DeviceID)
				if err := f.pushWS(id.AgentID, idA); err != nil {
					t.Fatal(err)
				}
			}
			if queuedBefore {
				push()
			}
			f.dropSockets()
			eventually(t, 2*time.Second, func() bool { return f.frameCount(agentws.ReconcileHelloType) == 2 }, "no reconnect")
			if !queuedBefore {
				push()
			}
			eventually(t, 3*time.Second, func() bool { return f.result(idA) != "" }, "never sent again")
			time.Sleep(50 * ms)
			want := uint64(0)
			if queuedBefore {
				want = 1
			}
			if got := reconcileOf(rec).ReconnectToResolutionMs.Count; got != want {
				t.Fatalf("resolved %d, want %d", got, want)
			}
		})
	}
}

// A server that fails every heartbeat of an agent with a command waiting has had
// its chance to hand it over: the end of the run does not excuse the command.
func TestClaimThatAlwaysFailsIsNotCutOff(t *testing.T) {
	f := newFakeAPI(t)
	bend(f, func(w http.ResponseWriter, r *http.Request) bool {
		if RouteKey(r.Method, r.URL.Path) != RouteHeartbeat {
			return false
		}
		w.WriteHeader(http.StatusInternalServerError)
		return true
	})
	_, id, rec, cancel := runAgent(t, f, func(c *Config) { c.WSEnabled = false })
	rec.Ledger().Dispatched(idA, id.DeviceID)
	time.Sleep(400 * ms) // several heartbeats
	cancel()
	rec.Ledger().SetRunEnd(time.Now(), time.Minute)
	rec.Ledger().SetRow(idA, RowState{Status: "pending"})
	if r := rec.Ledger().Report(); r.Rows.CutOffByRunEnd != 0 || r.Open.NeverAccepted != 1 {
		t.Fatalf("rows %+v open %+v", r.Rows, r.Open)
	}
}

// With no socket there is nothing to lose: the fault must not mark the result.
func TestReplayWithoutASocketIsNotADroppedResult(t *testing.T) {
	cfg := DefaultConfig()
	cfg.Faults.DropResult = 1
	rec := newTestRecorder()
	a := NewAgent(&cfg, rec, Identity{DeviceID: dev}, nil)
	a.store.intake(a.store.session(), command(idA))
	a.store.finish(completed(idA))
	if a.sendStored(idA) == 0 || rec.Ledger().Report().Faults.ResultsDropped != 0 {
		t.Fatal("a result that could not be sent was counted as dropped")
	}
}

// What the server did not get an answer for is not proven, and what it refuses
// or cannot be read leaves a trace in the report.
func TestAnswerThatWasNotSentProvesNothing(t *testing.T) {
	cfg := DefaultConfig()
	rec := newTestRecorder()
	a := NewAgent(&cfg, rec, Identity{DeviceID: dev}, nil)
	s := a.ws.(*wsSession) // not connected: the write fails
	s.link = link{session: a.store.session(), replay: &resultReplay{s: s}}
	s.answer(ask(reqA, idA))
	rec.Ledger().Delivered(idB, dev)
	rec.Ledger().SetRow(idA, RowState{Status: "failed", Result: notReceived})
	if r := rec.Ledger().Report(); r.Rows.NotReceivedUnproven != 1 {
		t.Fatalf("rows %+v", r.Rows)
	}
	if n := reconcileOf(rec).Answers[string(agentws.ReconcileNeverAccepted)]; n != 0 {
		t.Fatalf("%d answers counted, none was sent", n)
	}
}

func TestServerErrorsAndUnreadableCommandsAreCounted(t *testing.T) {
	cfg := DefaultConfig()
	rec := newTestRecorder()
	s := NewAgent(&cfg, rec, Identity{DeviceID: dev}, nil).ws.(*wsSession)
	s.handle([]byte(`{"type":"error","code":"INVALID_MESSAGE","messageType":"reconcile_hello"}`))
	s.handle([]byte(`{"type":"error","code":"INVALID_MESSAGE","messageType":"command_result","commandId":"` + idA + `"}`))
	s.handle([]byte(`{"type":"run_script","id":"` + idA + `","payload":"not an object"}`))
	for kind, want := range map[string]uint64{"error INVALID_MESSAGE": 2, "unparseable": 1} {
		if got := rec.frames[kind]; got != want {
			t.Errorf("%s: %d, want %d (%v)", kind, got, want, rec.frames)
		}
	}
}

// A replay is a send like any other: the fault can lose it too.
func TestDropResultFaultAlsoLosesReplays(t *testing.T) {
	f := newFakeAPI(t)
	_, id, rec, _ := runAgent(t, f, func(c *Config) { c.Faults.DropResult = 1 })
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.pushWS(id.AgentID, idA); err != nil {
		t.Fatal(err)
	}
	dropped := func() uint64 { return rec.Ledger().Report().Faults.ResultsDropped }
	eventually(t, 2*time.Second, func() bool { return dropped() == 1 }, "the result was not dropped")
	f.dropSockets()
	eventually(t, 2*time.Second, func() bool { return dropped() == 2 }, "the replay was not dropped")
	if f.result(idA) != "" || reconcileOf(rec).ResultReplays != 0 {
		t.Fatal("a dropped replay arrived, or was counted as sent")
	}
}

// Session-bound commands are answered on the socket and nowhere else.
func TestSessionBoundCommandHasNoRESTCopy(t *testing.T) {
	f := newFakeAPI(t)
	a, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	if err := f.push(id.AgentID, agentws.Command{ID: idA, Type: "terminal_start"}); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return f.result(idA) == "ws" }, "not answered")
	time.Sleep(50 * ms)
	if n := f.count(RouteCommandResult); n != 0 || a.store.commands[idA] != nil {
		t.Fatalf("%d REST submits, stored %v", n, a.store.commands[idA])
	}
}
