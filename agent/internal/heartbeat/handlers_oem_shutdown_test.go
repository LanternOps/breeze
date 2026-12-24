package heartbeat

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	gwebsocket "github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/authenticode"
	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/oemupdates"
	"github.com/breeze-rmm/agent/internal/procident"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

// #14818: an agent stop while a vendor tool runs. These tests drive the stop
// through the worker pool's own shutdown path, over a real websocket, and then
// the next agent start. The orphan tests cover only the next start.

// vendorAPI is the API side: it hands the agent commands over the websocket
// and records every result it gets, over the socket (which it acknowledges) or
// as a POST.
type vendorAPI struct {
	*httptest.Server
	send chan map[string]any
	// frames and posts carry the raw bytes received.
	frames, posts chan []byte
}

func newVendorAPI(t *testing.T) *vendorAPI {
	t.Helper()
	s := &vendorAPI{send: make(chan map[string]any, 8), frames: make(chan []byte, 64), posts: make(chan []byte, 64)}
	upgrader := gwebsocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !gwebsocket.IsWebSocketUpgrade(r) {
			body, _ := io.ReadAll(r.Body)
			if strings.HasSuffix(r.URL.Path, "/result") {
				s.posts <- body
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		var writeMu sync.Mutex
		write := func(msg map[string]any) {
			writeMu.Lock()
			defer writeMu.Unlock()
			_ = conn.WriteJSON(msg)
		}
		write(map[string]any{"type": "connected"})
		gone := make(chan struct{})
		defer close(gone)
		go func() {
			for {
				select {
				case msg := <-s.send:
					write(msg)
				case <-gone:
					return
				}
			}
		}()
		for {
			_, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var head struct {
				Type      string `json:"type"`
				CommandID string `json:"commandId"`
			}
			if json.Unmarshal(msg, &head) == nil && head.Type == "command_result" {
				s.frames <- msg
				write(map[string]any{"type": "ack", "commandId": head.CommandID})
			}
		}
	}))
	t.Cleanup(s.Close)
	return s
}

// agentProcess is one agent process's command plumbing: pool, journal, outbox
// and websocket client, on a shared state directory.
type agentProcess struct {
	h  *Heartbeat
	ws *websocket.Client
	// answered gets one value per command over the socket, once the heartbeat
	// has decided what to answer.
	answered chan struct{}
}

func startAgentProcess(t *testing.T, srv *vendorAPI, root string, setup ...func(*Heartbeat)) *agentProcess {
	t.Helper()
	h := newResultSubmitHeartbeat(srv.URL)
	h.pool = workerpool.New(1, 4)
	h.stopChan = make(chan struct{})
	h.seenCommands = make(map[string]time.Time)
	h.resultOutbox = newResultOutbox(root)
	h.commandJournal = newCommandJournal(commandJournalDir(root))
	h.tunnelMgr = nil // a zero Manager cannot be stopped
	h.accepting.Store(true)
	for _, f := range setup {
		f(h)
	}
	answered := make(chan struct{}, 8)
	ws := websocket.New(&websocket.Config{ServerURL: srv.URL, AgentID: "agent-1", AuthToken: secmem.NewSecureString("t"), StartDialWindow: noStartDialJitter()},
		func(cmd websocket.Command) websocket.CommandResult {
			result := h.HandleCommand(cmd)
			answered <- struct{}{}
			return result
		})
	h.SetWebSocketClient(ws)
	awaitTwins(t, h)
	go ws.Start()
	t.Cleanup(ws.Stop)
	return &agentProcess{h: h, ws: ws, answered: answered}
}

// stop is agentapp's shutdownAgent order: stop intake, drain (which times out
// here), stop the socket, stop the heartbeat.
func (p *agentProcess) stop() {
	p.drain()
	p.ws.Stop()
	p.h.Stop()
}

func (p *agentProcess) drain() {
	p.h.StopAcceptingCommands()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	p.h.DrainAndWait(ctx)
}

// vendorRun is the machine side of a Dell run: a two-step lane (a read-only
// scan, then the apply) whose processes run until the test ends them, writing
// where the real tool writes.
type vendorRun struct {
	dir   string // the store's own directory, which outlives the process
	guard string
	root  string

	mu      sync.Mutex
	alive   map[int32]bool
	nextPID int32

	// started gets each vendor process once it exists and is recorded.
	started chan string
	// exit ends the running vendor process normally. A test that stands for an
	// agent process ending never sends: the run's goroutine then stays blocked,
	// as a dead process's code never runs again.
	exit chan struct{}
}

func newVendorRun(t *testing.T) *vendorRun {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	v := &vendorRun{
		dir: filepath.Join(base, "oem"), guard: filepath.Join(base, "guard"), root: t.TempDir(),
		alive: map[int32]bool{}, nextPID: 5000,
		started: make(chan string, 4), exit: make(chan struct{}),
	}
	prevStore, prevAlive, prevGuard, prevGOOS := oemStore, oemProcessAlive, oemRecoveryGuard, oemGOOS
	prevElevated, prevLane, prevDeps := oemElevated, oemLaneFor, oemDepsFor
	oemGOOS = "windows"
	oemElevated = func() bool { return true }
	oemProcessAlive = v.processAlive
	oemStore = func() oemupdates.Store { return nextProcessStore{oemupdates.NewDirStore(v.dir)} }
	oemRecoveryGuard = func() oemupdates.FlashGuard { return v.newGuard() }
	oemLaneFor = func(string) (oemupdates.Lane, bool) { return vendorLane{v}, true }
	oemDepsFor = func(*Heartbeat, string) oemupdates.Deps {
		return oemupdates.Deps{
			Exec: vendorExec{v}, Verifier: vendorSigner{}, Store: oemupdates.NewDirStore(v.dir),
			Guard: v.newGuard(), Elevated: func() bool { return true }, ProcessAlive: v.processAlive,
		}
	}
	t.Cleanup(func() {
		oemStore, oemProcessAlive, oemRecoveryGuard, oemGOOS = prevStore, prevAlive, prevGuard, prevGOOS
		oemElevated, oemLaneFor, oemDepsFor = prevElevated, prevLane, prevDeps
	})
	return v
}

// nextProcessStore is the same directory seen from another agent process: the
// run lock is per process, so it must not share the first one's key.
type nextProcessStore struct{ oemupdates.Store }

func (s nextProcessStore) Key() string { return s.Store.Key() + "#next" }

func (v *vendorRun) newGuard() *flashguard.Guard {
	return flashguard.New(v.guard, flashguard.WithProcessChecks(procident.Self, func(r procident.Ref) (bool, error) {
		if self, err := procident.Self(); err == nil && r == self {
			return true, nil
		}
		return v.processAlive(r)
	}))
}

func (v *vendorRun) processAlive(r procident.Ref) (bool, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.alive[r.PID], nil
}

func (v *vendorRun) spawn() procident.Ref {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.nextPID++
	v.alive[v.nextPID] = true
	return procident.Ref{PID: v.nextPID, CreatedMs: 9}
}

// toolExits ends the vendor process that outlived the agent, leaving out as
// what it printed.
func (v *vendorRun) toolExits(t *testing.T, file, out string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(v.dir, "work", file), []byte(out), 0o600); err != nil {
		t.Fatal(err)
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	for pid := range v.alive {
		v.alive[pid] = false
	}
}

// agentDies ends the first agent process for good and leaves the run's marker
// as another process finds it. The test process is that agent, so its identity
// in the marker is replaced.
func (v *vendorRun) agentDies(t *testing.T) {
	t.Helper()
	store := oemStore()
	m, err := oemupdates.ReadMarker(store)
	if err != nil {
		t.Fatal(err)
	}
	m.Agent = &procident.Ref{PID: 1, CreatedMs: 1}
	if err := oemupdates.WriteMarker(store, m); err != nil {
		t.Fatal(err)
	}
}

type vendorExec struct{ v *vendorRun }

func (e vendorExec) Run(_ context.Context, spec oemupdates.ExecSpec) (oemupdates.ExecResult, error) {
	ref := e.v.spawn()
	if err := os.WriteFile(spec.StdoutFile, nil, 0o600); err != nil {
		return oemupdates.ExecResult{}, err
	}
	spec.OnStart(ref)
	e.v.started <- spec.Args[0]
	<-e.v.exit
	return oemupdates.ExecResult{}, nil
}

type vendorSigner struct{}

func (vendorSigner) Verify(string) (authenticode.Signer, error) {
	return authenticode.Signer{Subject: "Dell Technologies Inc."}, nil
}

type vendorLane struct{ v *vendorRun }

func (l vendorLane) ID() string { return "dell" }
func (l vendorLane) Gate() *oemupdates.ToolGate {
	return oemupdates.NewToolGate("vendor", func() oemupdates.ToolState {
		return oemupdates.ToolState{Present: true, Path: "/vendor/dcu-cli", Version: "5.7.2"}
	})
}
func (l vendorLane) Allow() oemupdates.LaneAllowlist {
	return oemupdates.LaneAllowlist{Publishers: []string{"Dell Technologies Inc."}}
}
func (l vendorLane) ToolVersion(string) (string, error) { return "5.7.2", nil }
func (l vendorLane) FlashesOutsideFilter() bool         { return true }
func (l vendorLane) Range() oemupdates.VersionRange {
	return oemupdates.VersionRange{Min: "5.7.1", MaxExclusive: "6.0.0"}
}
func (l vendorLane) Filter(cats, blocked []string) (oemupdates.FilterPlan, error) {
	return oemupdates.FilterPlan{Categories: cats, BlockedIDs: blocked}, nil
}
func (l vendorLane) Apply(ctx context.Context, tool oemupdates.ToolState, plan oemupdates.FilterPlan, ex oemupdates.Exec) (oemupdates.RunResult, error) {
	res := oemupdates.RunResult{Lane: "dell", Takeover: oemupdates.TakeoverNotAttempted}
	// As the Dell lane's section is: the installs run outside the tool.
	if err := l.v.newGuard().SetDetached(journalTestCmdID); err != nil {
		return res, err
	}
	for _, step := range []oemupdates.ExecSpec{
		{Path: tool.Path, Args: []string{"/scan"}, StdoutFile: filepath.Join(plan.WorkDir, "dell-scan.out"), ReadOnly: true},
		{Path: tool.Path, Args: []string{"/applyUpdates"}, StdoutFile: filepath.Join(plan.WorkDir, "dell-apply.out")},
	} {
		if _, err := ex.Run(ctx, step); err != nil {
			return res, err
		}
	}
	res.Outcome = oemupdates.OutcomeNoUpdates
	return res, nil
}
func (l vendorLane) SkippedForNoReboot() []string        { return nil }
func (l vendorLane) InstallArgs(string, string) []string { return nil }
func (l vendorLane) Prerequisite(string) (oemupdates.PrerequisiteHandler, bool) {
	return oemupdates.PrerequisiteHandler{}, false
}

func (v *vendorRun) waitStep(t *testing.T, want string) {
	t.Helper()
	select {
	case got := <-v.started:
		if got != want {
			t.Fatalf("vendor process = %q, want %q", got, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("the vendor tool never started %s", want)
	}
}

func (s *vendorAPI) noResult(t *testing.T, when string) {
	t.Helper()
	select {
	case got := <-s.frames:
		t.Fatalf("%s: result over the socket: %s", when, got)
	case got := <-s.posts:
		t.Fatalf("%s: result POSTed: %s", when, got)
	case <-time.After(200 * time.Millisecond):
	}
}

// oneRunResult waits for exactly one result over the socket and none by POST.
func (s *vendorAPI) oneRunResult(t *testing.T) oemupdates.RunResult {
	t.Helper()
	var frame websocket.CommandResult
	select {
	case raw := <-s.frames:
		if err := json.Unmarshal(raw, &frame); err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the run's result never reached the server")
	}
	s.noResult(t, "after the run's one result")
	if frame.CommandID != journalTestCmdID {
		t.Fatalf("result for %q", frame.CommandID)
	}
	var rr oemupdates.RunResult
	if err := json.Unmarshal([]byte(frame.Stdout), &rr); err != nil {
		t.Fatalf("the result is not a run result: %v (%+v)", err, frame)
	}
	if err := rr.Validate(); err != nil {
		t.Fatal(err)
	}
	return rr
}

func (v *vendorRun) startRun(t *testing.T, srv *vendorAPI) *agentProcess {
	t.Helper()
	p := startAgentProcess(t, srv, v.root)
	srv.send <- map[string]any{"id": journalTestCmdID, "type": tools.CmdOemUpdateRun, "payload": oemPayload(t, nil)}
	v.waitStep(t, "/scan")
	return p
}

// nextStart is the next agent process, in the constructor's order: the journal,
// then the run marker, then the socket and the orphan watch.
func (v *vendorRun) nextStart(t *testing.T, srv *vendorAPI) (p *agentProcess, tick chan time.Time, watchDone chan struct{}) {
	t.Helper()
	j, outbox := newCommandJournal(commandJournalDir(v.root)), newResultOutbox(v.root)
	j.Recover(outbox)
	recoverOemRunsAtStart(j, outbox)
	p = startAgentProcess(t, srv, v.root)
	deadline := time.Now().Add(10 * time.Second)
	for !p.ws.IsConnected() {
		if time.Now().After(deadline) {
			t.Fatal("the restarted agent never connected")
		}
		time.Sleep(5 * time.Millisecond)
	}
	tick, watchDone = make(chan time.Time), make(chan struct{})
	go func() {
		watchOrphanedOemRun(p.h.stopChan, tick, p.h.commandJournal, p.h.resultOutbox, p.h.flushOutboxIfConnected)
		close(watchDone)
	}()
	return p, tick, watchDone
}

// reportsNothingAtStop stops the agent and checks that it neither sent a result
// for the run nor left one to send on the next connect.
func (v *vendorRun) reportsNothingAtStop(t *testing.T, srv *vendorAPI, p *agentProcess) {
	t.Helper()
	p.stop()
	v.nothingReported(t, srv, p)
}

func (v *vendorRun) nothingReported(t *testing.T, srv *vendorAPI, p *agentProcess) {
	t.Helper()
	waitClosed(t, p.answered, "the stop to reach the run's delivery")
	srv.noResult(t, "after the agent stop")
	if pending := jsonFilesIn(t, v.root); len(pending) != 0 {
		t.Fatalf("outbox = %v after the agent stop; the next connect would report the run", pending)
	}
	if left := jsonFilesIn(t, commandJournalDir(v.root)); len(left) != 1 {
		t.Fatalf("journal = %v; the run's entry must stay for the next start", left)
	}
}

// reportedOnce checks that nothing is left that could report the run again.
func (v *vendorRun) reportedOnce(t *testing.T) {
	t.Helper()
	if left := jsonFilesIn(t, commandJournalDir(v.root)); len(left) != 0 {
		t.Fatalf("journal = %v after the report", left)
	}
	awaitCond(t, "the outbox to be empty after the report", func() bool { return len(jsonFilesIn(t, v.root)) == 0 })
	if _, open := oemupdates.ReadInterruptedMarker(oemStore()); open {
		t.Fatal("marker still open after the report")
	}
}

// An agent stop while the apply runs sends nothing for the run: not over the
// socket, not as a POST, not from the outbox on the next connect. When the tool
// exits, the restarted agent delivers what it printed, once.
func TestAnAgentStopDuringAVendorRunDeliversOnlyTheToolsOwnResult(t *testing.T) {
	v, srv := newVendorRun(t), newVendorAPI(t)
	p := v.startRun(t, srv)
	v.exit <- struct{}{} // the scan ends
	v.waitStep(t, "/applyUpdates")

	v.reportsNothingAtStop(t, srv, p)
	v.agentDies(t)
	_, tick, done := v.nextStart(t, srv)
	sendTick(t, tick, done)
	srv.noResult(t, "while the tool still runs")

	v.toolExits(t, "dell-apply.out", orphanApplyFailed)
	sendTick(t, tick, done)
	got := srv.oneRunResult(t)
	if got.Outcome != oemupdates.OutcomeFailed || errorCodeString(got) != "updates_failed" || got.RebootRequired {
		t.Fatalf("result = %+v; want what the tool reported", got)
	}
	waitClosed(t, done, "the watch")
	v.reportedOnce(t)
}

// The tool may finish while no agent runs: the next start reads what it did and
// delivers it on its first connect.
func TestAVendorRunThatFinishedWhileTheAgentWasDownIsDeliveredAtTheNextStart(t *testing.T) {
	v, srv := newVendorRun(t), newVendorAPI(t)
	p := v.startRun(t, srv)
	v.exit <- struct{}{} // the scan ends
	v.waitStep(t, "/applyUpdates")
	v.reportsNothingAtStop(t, srv, p)
	v.agentDies(t)
	v.toolExits(t, "dell-apply.out", orphanApplyFailed)

	_, _, done := v.nextStart(t, srv)
	if got := srv.oneRunResult(t); got.Outcome != oemupdates.OutcomeFailed || errorCodeString(got) != "updates_failed" {
		t.Fatalf("result = %+v; want what the tool reported", got)
	}
	waitClosed(t, done, "the watch")
	v.reportedOnce(t)
}

// A stop during the scan: nothing was applied. The result says so once the scan
// exits, and the device takes a new run at once.
func TestAnAgentStopDuringTheScanSaysNothingWasAppliedAndFreesTheDevice(t *testing.T) {
	v, srv := newVendorRun(t), newVendorAPI(t)
	p := v.startRun(t, srv)
	v.reportsNothingAtStop(t, srv, p)
	v.agentDies(t)

	_, tick, done := v.nextStart(t, srv)
	sendTick(t, tick, done)
	srv.noResult(t, "while the scan still runs")
	if _, active := v.newGuard().Active(); !active {
		t.Fatal("the flash guard section ended while the scan still runs")
	}

	v.toolExits(t, "dell-scan.out", orphanScan)
	sendTick(t, tick, done)
	got := srv.oneRunResult(t)
	if got.Outcome != oemupdates.OutcomeInterrupted || errorCodeString(got) != "agent_restarted_before_install" ||
		got.RebootRequired || got.ShutdownRequired || len(got.Items) != 0 {
		t.Fatalf("result = %+v; want interrupted with nothing applied", got)
	}
	waitClosed(t, done, "the watch")
	v.reportedOnce(t)
	if s, active := v.newGuard().Active(); active {
		t.Fatalf("section = %+v; a scan must not block the device", s)
	}
}

// The tool exits after the stop but before the process does: the run ends in
// this process, and its own full result goes out on the next connect.
func TestAVendorRunThatEndsDuringTheStopKeepsItsOwnResult(t *testing.T) {
	v, srv := newVendorRun(t), newVendorAPI(t)
	p := v.startRun(t, srv)
	v.exit <- struct{}{}
	v.waitStep(t, "/applyUpdates")
	v.reportsNothingAtStop(t, srv, p)

	v.exit <- struct{}{} // the apply ends normally
	deadline := time.Now().Add(10 * time.Second)
	for len(jsonFilesIn(t, commandJournalDir(v.root))) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("the run ended but its result was not kept")
		}
		time.Sleep(5 * time.Millisecond)
	}
	srv.noResult(t, "from the stopping agent")
	v.agentDies(t)

	_, _, done := v.nextStart(t, srv)
	if got := srv.oneRunResult(t); got.Outcome != oemupdates.OutcomeNoUpdates || got.ErrorCode != nil {
		t.Fatalf("result = %+v; want the run's own", got)
	}
	waitClosed(t, done, "the watch")
	v.reportedOnce(t)
}

// While the agent refuses new work, as it stops or is about to restart, the
// server may deliver the run again. The refusal other commands get would close
// it.
func TestARunningVendorRunDeliveredAgainIsNotRefused(t *testing.T) {
	for _, c := range []struct {
		name    string
		refuse  func(h *Heartbeat)
		refusal string
	}{
		{"as the agent stops", (*Heartbeat).StopAcceptingCommands, "agent is shutting down"},
		{"before an identity restart", func(h *Heartbeat) {
			until := identitySyncNow().Add(time.Minute)
			h.identitySync.intakePausedUntil.Store(&until)
		}, identityRestartRefusal},
	} {
		t.Run(c.name, func(t *testing.T) {
			v, srv := newVendorRun(t), newVendorAPI(t)
			p := v.startRun(t, srv)
			c.refuse(p.h)
			again := p.h.HandleCommand(websocket.Command{ID: journalTestCmdID, Type: tools.CmdOemUpdateRun, Payload: oemPayload(t, nil)})
			if again.Status != tools.StatusResultHandedOff {
				t.Fatalf("second delivery = %+v; want nothing sent", again)
			}
			other := p.h.HandleCommand(websocket.Command{ID: oemTestCmdID, Type: tools.CmdOemUpdateRun, Payload: oemPayload(t, nil)})
			if want := (websocket.CommandResult{CommandID: oemTestCmdID, Status: "failed", ExitCode: 1, Error: c.refusal}); !reflect.DeepEqual(other, want) {
				t.Fatalf("a run that is not going on = %+v, want %+v", other, want)
			}
		})
	}
}

// The same, for a second delivery that is already waiting for a worker when the
// stop comes. One that no other delivery is running does get the shutdown
// result, since nothing else will report it. Neither can start afterwards.
func TestAQueuedVendorRunIsReportedAtTheStopOnlyIfItIsNotRunning(t *testing.T) {
	h := &Heartbeat{commandJournal: newCommandJournal(t.TempDir())}
	running := Command{ID: journalTestCmdID, Type: tools.CmdOemUpdateRun}
	h.commandJournal.Begin(running)
	var second, only atomic.Bool
	if res, _ := h.overtakenByStop(running, &second, nil, shuttingDownError); res.Status != tools.StatusResultHandedOff {
		t.Fatal("a queued second delivery reports a run that is still going on")
	}
	if res, fate := h.overtakenByStop(Command{ID: oemTestCmdID, Type: tools.CmdOemUpdateRun}, &only, nil, shuttingDownError); res.Error != shuttingDownError || fate != fateNeverRan {
		t.Fatal("a run that never started was left for nobody to report")
	}
	if !second.Load() || !only.Load() {
		t.Fatal("a worker can still start a delivery the stop has dealt with")
	}
}

// A heartbeat that stops without the drain giving up first ends the wait on
// another path. It sends nothing either.
func TestAHeartbeatStopDuringAVendorRunSendsNothing(t *testing.T) {
	v, srv := newVendorRun(t), newVendorAPI(t)
	p := v.startRun(t, srv)
	close(p.h.stopChan)
	v.nothingReported(t, srv, p)
}

// Without a live socket a pending result stays on disk: the client would hold
// it in memory only, and a kill before the next connect would lose it.
func TestFlushOutboxIfConnectedKeepsResultsWithoutASocket(t *testing.T) {
	root := t.TempDir()
	h := &Heartbeat{resultOutbox: newResultOutbox(root)}
	h.resultOutbox.Enqueue(testResult(journalTestCmdID))
	h.flushOutboxIfConnected() // no client yet
	h.SetWebSocketClient(websocket.New(&websocket.Config{ServerURL: "http://localhost", AgentID: "a", AuthToken: secmem.NewSecureString("t")},
		func(websocket.Command) websocket.CommandResult { return websocket.CommandResult{} }))
	h.flushOutboxIfConnected()
	if left := jsonFilesIn(t, root); len(left) != 1 {
		t.Fatalf("outbox = %v; want the result kept for the next connect", left)
	}
}

// A vendor run still queued behind other work never started. It keeps the
// shutdown result, and must not start after it.
func TestAVendorRunStillQueuedAtTheStopIsReportedAndNeverStarts(t *testing.T) {
	v, srv := newVendorRun(t), newVendorAPI(t)
	// The delivery logs its first wait only once the run is in the queue.
	waiting := &logSignal{text: "command still in flight after watchdog interval", seen: make(chan struct{})}
	logging.Init("text", "info", waiting)
	t.Cleanup(func() { logging.Init("text", "info", nil) })
	p := startAgentProcess(t, srv, v.root, func(h *Heartbeat) { h.commandInFlightWarnAfter = 5 * time.Millisecond })
	busy, release := make(chan struct{}), make(chan struct{})
	if !p.h.pool.Submit(func() { close(busy); <-release }) {
		t.Fatal("pool refused the blocking task")
	}
	waitClosed(t, busy, "the blocking task")
	srv.send <- map[string]any{"id": journalTestCmdID, "type": tools.CmdOemUpdateRun, "payload": oemPayload(t, nil)}
	waitClosed(t, waiting.seen, "the run to be queued")

	p.drain()
	srv.wantPost(t, standInDuringShutdown)
	p.stop()
	close(release)
	// The worker is free: it must be done with the queue without running the
	// vendor tool, which would keep it busy.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	p.h.pool.Drain(ctx)
	if ctx.Err() != nil || len(v.started) != 0 {
		t.Fatal("the vendor tool started after the run was reported failed")
	}
	if left := jsonFilesIn(t, commandJournalDir(v.root)); len(left) != 0 {
		t.Fatalf("journal = %v for a run that never started", left)
	}
}

// logSignal closes seen at the first log line that contains text.
type logSignal struct {
	text string
	seen chan struct{}
	once sync.Once
}

func (l *logSignal) Write(line []byte) (int, error) {
	if strings.Contains(string(line), l.text) {
		l.once.Do(func() { close(l.seen) })
	}
	return len(line), nil
}

const (
	standInDuringShutdown = `{"status":"failed","exitCode":1,"error":"command execution interrupted during shutdown"}`
	standInAtStop         = `{"status":"failed","exitCode":1,"error":"agent is shutting down"}`
)

// Every other command type keeps the shutdown result it had, byte for byte, on
// each path that carries it.
func TestOtherCommandsKeepTheirShutdownResult(t *testing.T) {
	for _, cmdType := range []string{tools.CmdInstallPatches, tools.CmdScript, tools.CmdOemUpdateRelease} {
		t.Run(cmdType, func(t *testing.T) {
			release := blockHandler(t, cmdType)
			srv, root := newVendorAPI(t), t.TempDir()
			p := startAgentProcess(t, srv, root)
			release.endBeforeTheTestDoes(t, p.h)
			srv.send <- map[string]any{"id": journalTestCmdID, "type": cmdType, "payload": map[string]any{}}
			waitClosed(t, release.running, "the command")

			// Not the heartbeat's own stop yet: it answers in other words.
			p.drain()
			srv.wantPost(t, standInDuringShutdown)
			p.stop()
			// The socket's copy is written if the socket still lives, or waits
			// in the outbox.
			raw := srv.frameOrOutboxed(t, root)
			const want = `{"type":"command_result","commandId":"` + journalTestCmdID +
				`","status":"failed","exitCode":1,"error":"command execution interrupted during shutdown"}`
			if string(raw) != want {
				t.Fatalf("socket result = %s\nwant %s", raw, want)
			}
		})
		t.Run(cmdType+" at the heartbeat's stop", func(t *testing.T) {
			release := blockHandler(t, cmdType)
			srv := newVendorAPI(t)
			p := startAgentProcess(t, srv, t.TempDir())
			release.endBeforeTheTestDoes(t, p.h)
			got := make(chan websocket.CommandResult, 1)
			go func() { got <- p.h.HandleCommand(websocket.Command{ID: journalTestCmdID, Type: cmdType}) }()
			waitClosed(t, release.running, "the command")
			close(p.h.stopChan)
			srv.wantPost(t, standInAtStop)
			if r := <-got; r.Status != "failed" || r.ExitCode != 1 || r.Error != "agent is shutting down" {
				t.Fatalf("result = %+v", r)
			}
		})
	}
}

type blockedHandler struct {
	running chan struct{}
	end     func()
	// submitted closes once the agent has logged that a result went over REST,
	// the last line it writes for one.
	submitted *logSignal
}

// blockHandler replaces cmdType's handler with one that runs until the test
// ends.
func blockHandler(t *testing.T, cmdType string) blockedHandler {
	t.Helper()
	release := make(chan struct{})
	b := blockedHandler{running: make(chan struct{}), end: sync.OnceFunc(func() { close(release) }),
		submitted: &logSignal{text: "command completed", seen: make(chan struct{})}}
	logging.Init("text", "info", b.submitted)
	prev, had := handlerRegistry[cmdType]
	handlerRegistry[cmdType] = func(*Heartbeat, Command) tools.CommandResult {
		close(b.running)
		<-release
		return tools.CommandResult{Status: "completed"}
	}
	t.Cleanup(func() {
		b.end()
		logging.Init("text", "info", nil)
		if had {
			handlerRegistry[cmdType] = prev
		} else {
			delete(handlerRegistry, cmdType)
		}
	})
	return b
}

// endBeforeTheTestDoes has the test wait at its end until the released command
// is done and the result sent for it is submitted. Both happen on goroutines
// nobody else waits for, and they log: into the next test's buffer, if it has
// one.
func (b blockedHandler) endBeforeTheTestDoes(t *testing.T, h *Heartbeat) {
	t.Helper()
	t.Cleanup(func() {
		b.end()
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		h.pool.StopAccepting()
		h.pool.Drain(ctx)
		if ctx.Err() != nil {
			t.Error("the released command never ended")
		}
		if !t.Failed() { // or there may have been no result
			waitClosed(t, b.submitted.seen, "the result to be submitted")
		}
	})
}

func waitClosed(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(time.Minute):
		t.Fatalf("timed out waiting for %s", what)
	}
}

func (s *vendorAPI) wantPost(t *testing.T, want string) {
	t.Helper()
	select {
	case got := <-s.posts:
		if string(got) != want {
			t.Fatalf("POST = %s\nwant %s", got, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the shutdown result was never POSTed")
	}
}

// frameOrOutboxed returns the socket result's bytes, as received or as stored
// in the outbox.
func (s *vendorAPI) frameOrOutboxed(t *testing.T, root string) []byte {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case raw := <-s.frames:
			return raw
		case <-deadline:
			t.Fatal("no result reached the socket or the outbox")
		case <-time.After(5 * time.Millisecond):
		}
		files := jsonFilesIn(t, root)
		if len(files) == 0 {
			continue
		}
		data, err := os.ReadFile(files[0])
		if err != nil {
			t.Fatal(err)
		}
		var entry struct {
			Result json.RawMessage `json:"result"`
		}
		if err := json.Unmarshal(data, &entry); err != nil {
			t.Fatal(err)
		}
		return entry.Result
	}
}
