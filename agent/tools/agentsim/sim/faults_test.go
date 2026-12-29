package sim

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

func faultAgent(t *testing.T, f *fakeAPI, mutate func(*Config)) (Identity, *Recorder) {
	t.Helper()
	_, id, rec, _ := runAgent(t, f, mutate)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	return id, rec
}

func TestLedgerFollowsAnAnsweredCommand(t *testing.T) {
	f := newFakeAPI(t)
	id, rec := faultAgent(t, f, nil)
	for range 2 {
		if err := f.pushWS(id.AgentID, "c1"); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, 2*time.Second, func() bool {
		d, e := rec.Ledger().Counts("c1")
		return d == 2 && e == 1 && f.resultFrameCount("c1") == 1
	}, "want 2 deliveries, 1 execution and a result")
}

func TestFaultDropCommandFrameAfterServerWrote(t *testing.T) {
	f := newFakeAPI(t)
	id, rec := faultAgent(t, f, func(c *Config) { c.Faults.DropCommand = 1 })
	if err := f.pushWS(id.AgentID, "c1"); err != nil {
		t.Fatal(err) // the server's write succeeded
	}
	eventually(t, 2*time.Second, func() bool { return rec.Ledger().Report().Faults.CommandsDropped == 1 }, "frame not dropped")
	if d, e := rec.Ledger().Counts("c1"); d != 0 || e != 0 || f.result("c1") != "" {
		t.Fatalf("a dropped frame reached the agent: deliveries %d executions %d", d, e)
	}
	rec.Ledger().SetRow("c1", timedOutRow())
	if got := rec.Ledger().Report().Losses.NeverAccepted; got != 1 {
		t.Fatalf("never accepted %d, want 1", got)
	}
}

func TestFaultDropResultAfterAgentWrote(t *testing.T) {
	f := newFakeAPI(t)
	id, rec := faultAgent(t, f, func(c *Config) { c.Faults.DropResult = 1 })
	if err := f.pushWS(id.AgentID, "c1"); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return rec.Ledger().Report().Faults.ResultsDropped == 1 }, "result not dropped")
	time.Sleep(100 * ms)
	if _, e := rec.Ledger().Counts("c1"); e != 1 || f.result("c1") != "" {
		t.Fatalf("executions %d, server result %q", e, f.result("c1"))
	}
	rec.Ledger().SetRow("c1", timedOutRow())
	if got := rec.Ledger().Report().Losses.ResultLost; got != 1 {
		t.Fatalf("result lost %d, want 1", got)
	}
}

func TestFaultKillBetweenAcceptanceAndResult(t *testing.T) {
	f := newFakeAPI(t)
	id, rec := faultAgent(t, f, func(c *Config) { c.Faults.Kill = 1 })
	if err := f.pushWS(id.AgentID, "c1"); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return rec.Ledger().Report().Faults.Kills == 1 }, "agent not killed")
	eventually(t, 2*time.Second, func() bool { return rec.wsDisconnects.Load() >= 1 && rec.wsReconnects.Load() >= 1 }, "the restarted agent did not redial")
	if f.result("c1") != "" {
		t.Fatal("a killed agent sent a result")
	}
	rec.Ledger().SetRow("c1", timedOutRow())
	if got := rec.Ledger().Report().Losses.Uncertain; got != 1 {
		t.Fatalf("uncertain %d, want 1", got)
	}
	// The restart forgot the in-memory dedupe set, so the same id runs again:
	// the ledger, which outlives the agent, reports it.
	eventually(t, 2*time.Second, func() bool {
		_ = f.pushWS(id.AgentID, "c1")
		_, e := rec.Ledger().Counts("c1")
		return e >= 2
	}, "redelivery after a kill did not run")
	if got := rec.Ledger().Report().DuplicateExecutions; got != 1 {
		t.Fatalf("duplicate executions %d, want 1", got)
	}
}

func TestRunJoinsTheLedgerWithTheServersRows(t *testing.T) {
	f := newFakeAPI(t)
	cfg := runnerConfig(f, t.TempDir())
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	l := rep.Ledger
	if l == nil || l.LostCommands == nil || *l.LostCommands != 0 || l.DuplicateExecutions != 0 {
		t.Fatalf("ledger %+v", l)
	}
	if l.Rows.Completed == 0 || l.Rows.Unreadable != 0 || l.Rows.NotFound != 0 {
		t.Fatalf("rows %+v", l.Rows)
	}
}

func TestRunReportsResultsLostToAFault(t *testing.T) {
	f := newFakeAPI(t)
	f.setUnansweredRow("failed", true)
	cfg := runnerConfig(f, t.TempDir())
	cfg.Faults.DropResult = 1
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Ledger == nil || rep.Ledger.Losses == nil || rep.Ledger.Losses.ResultLost == 0 || rep.Ledger.Rows.Completed != 0 {
		t.Fatalf("ledger %+v", rep.Ledger)
	}
}

func TestRunWaitsForOpenRowsToTimeOut(t *testing.T) {
	f := newFakeAPI(t)
	f.setUnansweredRow("sent", false)
	cfg := runnerConfig(f, t.TempDir())
	cfg.Faults.DropResult = 1
	cfg.LedgerWait = 10 * time.Second
	shortLedgerPoll(t)
	go func() { time.Sleep(cfg.Duration + 300*ms); f.setUnansweredRow("failed", true) }()
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if !rep.Ledger.Conclusive || rep.Ledger.Rows.OpenSent != 0 || rep.Ledger.Losses.ResultLost == 0 {
		t.Fatalf("rows %+v losses %+v", rep.Ledger.Rows, rep.Ledger.Losses)
	}
}

func TestFaultFractionsAreValidated(t *testing.T) {
	cfg := DefaultConfig()
	cfg.ServerURL = "http://localhost:1"
	cfg.Faults.Kill = 1.5
	if err := cfg.Validate(); err == nil {
		t.Fatal("a fault fraction above 1 must be refused")
	}
}

// The API allows only a few logins per window: a long wait must reuse the token.
func TestRunWaitsWithoutLoggingInAgain(t *testing.T) {
	f := newFakeAPI(t)
	f.setUnansweredRow("sent", false)
	cfg := runnerConfig(f, t.TempDir())
	cfg.Faults.DropResult = 1
	cfg.LedgerWait = time.Second
	shortLedgerPoll(t)
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Ledger.Conclusive || rep.Ledger.Rows.OpenSent == 0 {
		t.Fatalf("ledger %+v", rep.Ledger)
	}
	if n := f.count("POST /auth/login"); n != 2 { // the 428 and its retry
		t.Fatalf("logins %d, want one login for the whole run", n)
	}
}

func TestRunReadsRowsThroughExpiredTokensRateLimitsAndErrors(t *testing.T) {
	f := newFakeAPI(t)
	f.setRowFailures(http.StatusUnauthorized, http.StatusTooManyRequests, http.StatusBadGateway, http.StatusBadGateway)
	cfg := runnerConfig(f, t.TempDir())
	shortLedgerPoll(t)
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if !rep.Ledger.Conclusive || rep.Ledger.Rows.Unreadable != 0 || rep.Ledger.JoinError != "" {
		t.Fatalf("ledger %+v", rep.Ledger)
	}
}

// The API can commit the row and die before it answers with the id.
func TestRunFindsCommandsWhoseDispatchAnswerWasLost(t *testing.T) {
	f := newFakeAPI(t)
	f.setLostDispatchAnswers(2)
	cfg := runnerConfig(f, t.TempDir())
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	l := rep.Ledger
	if l.UnknownDispatches != 0 || !l.Conclusive || l.Losses.NeverAccepted != 2 {
		t.Fatalf("ledger %+v losses %+v", l, l.Losses)
	}
}

func TestKillForgetsTheQueueAndQueuedCommandsAreUncertain(t *testing.T) {
	cfg := DefaultConfig()
	rec := newTestRecorder()
	a := NewAgent(&cfg, rec, Identity{DeviceID: dev}, nil)
	a.enqueue(agentws.Command{ID: "q1"}, "ws", a.store.session())
	a.restart(false)
	if len(a.commands) != 0 {
		t.Fatal("a killed process kept its queue")
	}
	rec.Ledger().SetRow("q1", timedOutRow())
	if got := rec.Ledger().Report().Losses.Uncertain; got != 1 {
		t.Fatalf("uncertain %d, want 1", got)
	}
}

func TestACommandRefusedByAFullQueueCanBeDeliveredAgain(t *testing.T) {
	cfg := DefaultConfig()
	rec := newTestRecorder()
	a := NewAgent(&cfg, rec, Identity{DeviceID: dev}, nil)
	for i := range cap(a.commands) {
		a.enqueue(agentws.Command{ID: fmt.Sprint("fill-", i)}, "ws", a.store.session())
	}
	a.enqueue(agentws.Command{ID: "late"}, "ws", a.store.session())
	<-a.commands
	a.enqueue(agentws.Command{ID: "late"}, "ws", a.store.session())
	if len(a.commands) != cap(a.commands) {
		t.Fatal("the refused command was remembered as seen")
	}
}

func TestCommandsHeldWhenTheRunEndsAreCutOff(t *testing.T) {
	f := newFakeAPI(t)
	_, id, rec, cancel := runAgent(t, f, func(c *Config) { c.CommandDelay = time.Minute })
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
	for _, c := range []string{"running", "queued"} {
		if err := f.pushWS(id.AgentID, c); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, 2*time.Second, func() bool {
		a, _ := rec.Ledger().Counts("running")
		b, _ := rec.Ledger().Counts("queued")
		return a == 1 && b == 1
	}, "not delivered")
	cancel()
	for _, c := range []string{"running", "queued"} {
		rec.Ledger().SetRow(c, timedOutRow())
	}
	eventually(t, 2*time.Second, func() bool { return rec.Ledger().Report().Rows.CutOffByRunEnd == 2 }, "not marked cut off")
}

func shortLedgerPoll(t *testing.T) {
	t.Helper()
	ledgerPoll = 50 * ms
	t.Cleanup(func() { ledgerPoll = defaultLedgerPoll })
}

func TestRunReportsACommanderThatCouldNotLogIn(t *testing.T) {
	f := newFakeAPI(t)
	f.setRefuseLogin(true)
	cfg := runnerConfig(f, t.TempDir())
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Ledger == nil || rep.Ledger.Conclusive || rep.Ledger.CommanderError == "" {
		t.Fatalf("ledger %+v", rep.Ledger)
	}
}
