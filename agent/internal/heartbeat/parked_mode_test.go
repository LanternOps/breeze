package heartbeat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/parked"
)

// #8318 D-1a: parked mode. These tests swap startParkedResume: no t.Parallel().

func parkedRefusal(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusForbidden)
	_, _ = w.Write([]byte(`{"error":"device_pending_assignment"}`))
}

// parkedTestHeartbeat is a minimal heartbeat wired to rs with a parked state
// whose observer is the heartbeat's own, and a captured resume.
func parkedTestHeartbeat(t *testing.T, rs *routeServer) (*Heartbeat, *parked.State, *resumeCapture) {
	t.Helper()
	h := newRecoveryMarkerTestHeartbeat(&config.Config{AgentID: "agent-1", ServerURL: rs.srv.URL, AuthToken: "t"})
	st := parked.New()
	h.SetParkedState(st)
	rc := &resumeCapture{}
	prev := startParkedResume
	startParkedResume = func(_ *Heartbeat, tasks []startupTask) {
		rc.mu.Lock()
		defer rc.mu.Unlock()
		rc.calls++
		rc.tasks = nil
		rc.runs = nil
		for _, task := range tasks {
			rc.tasks = append(rc.tasks, task.name)
			rc.runs = append(rc.runs, task.run)
		}
	}
	t.Cleanup(func() { startParkedResume = prev })
	return h, st, rc
}

type resumeCapture struct {
	mu    sync.Mutex
	calls int
	tasks []string
	// runs are the last resume's tasks, captured but not run.
	runs []func()
}

// runLast runs the last resume's captured tasks, as the stagger would.
func (rc *resumeCapture) runLast() {
	rc.mu.Lock()
	runs := append([]func(){}, rc.runs...)
	rc.mu.Unlock()
	for _, run := range runs {
		run()
	}
}

func (rc *resumeCapture) snapshot() (int, []string) {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return rc.calls, append([]string(nil), rc.tasks...)
}

func beatBody(parked bool) func(w http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		resp := map[string]any{"commands": []any{}}
		if parked {
			resp["parked"] = true
		}
		_ = json.NewEncoder(w).Encode(resp)
	}
}

func TestHeartbeatResponseParkedFlagParsing(t *testing.T) {
	cases := map[string]bool{
		`{"commands":[],"parked":true}`:  true,
		`{"commands":[],"parked":false}`: false,
		`{"commands":[]}`:                false,
		`{}`:                             false,
	}
	for body, want := range cases {
		var resp HeartbeatResponse
		if err := json.Unmarshal([]byte(body), &resp); err != nil {
			t.Fatalf("%s: %v", body, err)
		}
		if resp.Parked != want {
			t.Errorf("%s: Parked = %v, want %v", body, resp.Parked, want)
		}
	}
}

func TestParkedAllowsURLMirrorsTheServerAllowList(t *testing.T) {
	const base = "https://cp.example.com/api/v1/agents/agent-1/"
	allowed := []string{
		"heartbeat", "commands", "commands/0b9f7c1e-4f7e-4a55-9b39-2f0f9d1b8a10/result",
		"rotate-token", "rotate-token/confirm", "uninstall-intent", "rebind", "rebind-confirm",
		"attestation/challenge", "attestation/complete",
		"renew-cert", "renew-cert/challenge", "renew-cert/confirm",
	}
	refused := []string{
		"software", "hardware", "patches/pending", "patches/installed", "disks", "network",
		"sessions", "security/status", "security/recovery-keys", "process-sample", "reliability",
		"eventlogs", "boot-performance", "logs", "unifi-collectors", "management/posture",
		"commands/x/progress", "attestation", "attestation/other", "heartbeat/extra",
	}
	for _, r := range allowed {
		if !parkedAllowsURL(base + r) {
			t.Errorf("%s refused, want allowed", r)
		}
	}
	for _, r := range refused {
		if parkedAllowsURL(base + r) {
			t.Errorf("%s allowed, want refused", r)
		}
	}
	for _, u := range []string{
		"https://cp.example.com/api/v1/workspace/agent/crawl-config",
		"https://cp.example.com/api/v1/extensions/x/agents/agent-1/heartbeat",
		"::not a url",
	} {
		if parkedAllowsURL(u) {
			t.Errorf("%s allowed, want refused (not a core agent route)", u)
		}
	}
}

// Entering on a parked beat, leaving on the first full beat, one resume.
func TestParkedBeatEntersAndFullBeatLeavesAndResumes(t *testing.T) {
	rs := newRouteServer(t)
	const beat = "/api/v1/agents/agent-1/heartbeat"
	rs.answer(beat, beatBody(true))
	h, st, rc := parkedTestHeartbeat(t, rs)

	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("parked beat failed")
	}
	if !st.Parked() || !h.isParked() {
		t.Fatal("not parked after a parked beat")
	}
	// Further parked beats change nothing and resume nothing.
	h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"})
	if calls, _ := rc.snapshot(); calls != 0 {
		t.Fatalf("resumed %d times while still parked", calls)
	}

	stale := time.Now().Add(-48 * time.Hour)
	h.mu.Lock()
	h.lastInventoryUpdate, h.lastHardwareUpdate, h.lastPatchUpdate = stale, stale, stale
	h.mu.Unlock()

	rs.answer(beat, beatBody(false))
	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("full beat failed")
	}
	if st.Parked() {
		t.Fatal("still parked after a full beat")
	}
	calls, tasks := rc.snapshot()
	if calls != 1 {
		t.Fatalf("resume calls = %d, want 1", calls)
	}
	want := map[string]bool{"inventory": true, "hardware inventory": true, "patch inventory": true}
	for _, name := range tasks {
		delete(want, name)
	}
	if len(want) != 0 {
		t.Fatalf("resume tasks %v miss %v", tasks, want)
	}
	// The cadence gates the resume covers are stamped, so the tick that
	// follows does not send them a second time.
	h.mu.Lock()
	defer h.mu.Unlock()
	for name, ts := range map[string]time.Time{"inventory": h.lastInventoryUpdate, "hardware": h.lastHardwareUpdate, "patch": h.lastPatchUpdate} {
		if time.Since(ts) > time.Minute {
			t.Errorf("%s gate not stamped by the resume (%v)", name, ts)
		}
	}
}

// A server older than the field: no beat ever parks the agent and nothing
// resumes, exactly as before parked mode.
func TestOldServerBeatNeverParks(t *testing.T) {
	rs := newRouteServer(t)
	rs.answer("/api/v1/agents/agent-1/heartbeat", beatBody(false))
	h, st, rc := parkedTestHeartbeat(t, rs)
	for range 3 {
		if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
			t.Fatal("beat failed")
		}
	}
	if st.Parked() {
		t.Fatal("parked by a server that never sent the field")
	}
	if calls, _ := rc.snapshot(); calls != 0 {
		t.Fatalf("resume ran %d times without any parked episode", calls)
	}
	if err := h.sendInventoryData("software", map[string]any{}, "software"); err != nil {
		t.Fatalf("inventory send against an old server = %v, want it to go out", err)
	}
}

// While parked, every refused route is skipped before the request; the
// allow-listed ones still go out.
func TestParkedSendersMakeNoRequest(t *testing.T) {
	rs := newRouteServer(t)
	h, st, _ := parkedTestHeartbeat(t, rs)
	st.ObserveBeat(true)

	if err := h.sendInventoryData("software", map[string]any{}, "software"); !errors.Is(err, ErrDeferred) {
		t.Fatalf("inventory send while parked = %v, want ErrDeferred", err)
	}
	h.sendProcessSample()
	h.sendBootPerformance(&collectors.BootPerformanceMetrics{})
	h.sendInventory()
	h.sendPatchInventory()

	var hwCollects atomic.Int32
	h.hardwareCollectFn = func() (*collectors.HardwareInfo, error) {
		hwCollects.Add(1)
		return &collectors.HardwareInfo{}, nil
	}
	h.sendHardwareInventory()
	if n := hwCollects.Load(); n != 0 {
		t.Fatalf("hardware collected %d times while parked, want 0", n)
	}
	h.inventoryWg.Wait()

	if n := rs.total.Load(); n != 0 {
		t.Fatalf("requests while parked = %d, want 0", n)
	}
	// The allow-list stays open: attestation and the heartbeat are ready.
	if !h.loopReady("POST", h.attestationURL("challenge")) {
		t.Fatal("attestation challenge refused while parked")
	}
	if !h.loopReady("POST", h.agentRouteURL("heartbeat")) {
		t.Fatal("heartbeat refused while parked")
	}

	// Assigned: the same sender goes out again.
	st.ObserveBeat(false)
	if err := h.sendInventoryData("software", map[string]any{}, "software"); err != nil {
		t.Fatalf("inventory send after assignment = %v", err)
	}
}

// The 403 fallback: a refusal on any route parks the agent at once, before
// the next beat, and the next send makes no request.
func TestParkedRefusalFallbackParks(t *testing.T) {
	rs := newRouteServer(t)
	const software = "/api/v1/agents/agent-1/software"
	rs.answer(software, parkedRefusal)
	h, st, _ := parkedTestHeartbeat(t, rs)

	if err := h.sendInventoryData("software", map[string]any{}, "software"); err == nil {
		t.Fatal("a refused send reported success")
	}
	if !st.Parked() {
		t.Fatal("a device_pending_assignment refusal did not park the agent")
	}
	if err := h.sendInventoryData("disks", map[string]any{}, "disks"); !errors.Is(err, ErrDeferred) {
		t.Fatalf("send after the refusal = %v, want ErrDeferred", err)
	}
	if n := rs.count("/api/v1/agents/agent-1/disks"); n != 0 {
		t.Fatalf("disks requests after parking = %d, want 0", n)
	}

	// A plain 403 (another refusal) parks nothing.
	rs2 := newRouteServer(t)
	rs2.answer(software, func(w http.ResponseWriter) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"tenant_offboarding"}`))
	})
	h2, st2, _ := parkedTestHeartbeat(t, rs2)
	_ = h2.sendInventoryData("software", map[string]any{}, "software")
	if st2.Parked() {
		t.Fatal("an unrelated 403 parked the agent")
	}
}

// Old server + fallback: the refusal parks, the next beat (no field) leaves
// and mutes the refusal, and later refusals no longer park: no flapping.
func TestParkedRefusalAgainstOldServerDoesNotFlap(t *testing.T) {
	rs := newRouteServer(t)
	const software = "/api/v1/agents/agent-1/software"
	rs.answer(software, parkedRefusal)
	rs.answer("/api/v1/agents/agent-1/heartbeat", beatBody(false))
	h, st, rc := parkedTestHeartbeat(t, rs)

	_ = h.sendInventoryData("software", map[string]any{}, "software")
	if !st.Parked() {
		t.Fatal("refusal did not park")
	}
	h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"})
	if st.Parked() {
		t.Fatal("still parked after a beat without the field")
	}
	if calls, _ := rc.snapshot(); calls != 1 {
		t.Fatalf("resume calls = %d, want 1", calls)
	}
	for range 3 {
		_ = h.sendInventoryData("software", map[string]any{}, "software")
		h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"})
	}
	if st.Parked() {
		t.Fatal("muted refusal parked again")
	}
	if calls, _ := rc.snapshot(); calls != 1 {
		t.Fatalf("resume calls after more refusals = %d, want still 1", calls)
	}
}

func TestParkedSelfRenewIsHourly(t *testing.T) {
	h := &Heartbeat{}
	now := time.Now()
	first, second := h.parkedSelfRenewAllowed(now), h.parkedSelfRenewAllowed(now)
	if !first || !second {
		t.Fatal("a heartbeat without a parked state must never throttle renewal")
	}
	h.parkedState = parked.New()
	h.parkedState.ObserveBeat(true)
	if !h.parkedSelfRenewAllowed(now) {
		t.Fatal("first parked renewal refused")
	}
	if h.parkedSelfRenewAllowed(now.Add(59 * time.Minute)) {
		t.Fatal("second parked renewal within the hour allowed")
	}
	if !h.parkedSelfRenewAllowed(now.Add(61 * time.Minute)) {
		t.Fatal("parked renewal after the hour refused")
	}
}

// The first hardware-health run waits while parked (its route is outside the
// allow-list), runs after the startup stagger once assigned, and gives up on
// shutdown.
func TestHardwareHealthFirstRunWaitsForAssignment(t *testing.T) {
	stagger := make(chan time.Time)
	var asked time.Duration
	after := func(d time.Duration) <-chan time.Time { asked = d; return stagger }
	half := func() float64 { return 0.5 }

	// Not parked: no wait, no stagger.
	h := &Heartbeat{parkedState: parked.New()}
	h.hwContext, h.hwCancel = context.WithCancel(context.Background())
	defer h.hwCancel()
	if !h.waitHardwareHealthUntilAssigned(half, after) {
		t.Fatal("an unparked device waited")
	}
	if asked != 0 {
		t.Fatalf("stagger asked for an unparked device (%v)", asked)
	}

	// Parked: blocks until assignment, then waits the stagger.
	h.parkedState.ObserveBeat(true)
	done := make(chan bool, 1)
	go func() { done <- h.waitHardwareHealthUntilAssigned(half, after) }()
	select {
	case <-done:
		t.Fatal("returned while still parked")
	case <-time.After(50 * time.Millisecond):
	}
	h.parkedState.ObserveBeat(false)
	stagger <- time.Now()
	if !<-done {
		t.Fatal("returned false after assignment")
	}
	if want := startupStaggerWindow / 2; asked != want {
		t.Fatalf("stagger = %v, want %v", asked, want)
	}

	// Shutdown while parked: returns false.
	h.parkedState.ObserveBeat(true)
	go func() { done <- h.waitHardwareHealthUntilAssigned(half, after) }()
	h.hwCancel()
	select {
	case ok := <-done:
		if ok {
			t.Fatal("returned true on shutdown")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("did not return on shutdown")
	}
}

// A refusal after the first parked beat re-parks the device, and the next full
// beat leaves again. Each exit must not re-run the full startup scans: at most
// one resume per parkedResumeMinInterval.
func TestParkedResumeRunsAtMostOncePerInterval(t *testing.T) {
	rs := newRouteServer(t)
	const beat = "/api/v1/agents/agent-1/heartbeat"
	rs.answer(beat, beatBody(true))
	h, st, rc := parkedTestHeartbeat(t, rs)

	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("parked beat failed")
	}
	rs.answer(beat, beatBody(false))
	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("full beat failed")
	}
	if calls, _ := rc.snapshot(); calls != 1 {
		t.Fatalf("resumes after the first assignment = %d, want 1", calls)
	}

	// The sends ran: these tests do not run the real scans.
	markResumeSendsRan(h, time.Now())

	// Re-parked by refusals and released by full beats, again and again.
	for i := range 3 {
		if ev := st.NoteRefusal(); ev.Transition != parked.Entered {
			t.Fatalf("refusal %d did not re-park: %v", i, ev.Transition)
		}
		if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
			t.Fatalf("full beat %d failed", i)
		}
		if st.Parked() {
			t.Fatalf("still parked after full beat %d", i)
		}
	}
	if calls, _ := rc.snapshot(); calls != 1 {
		t.Fatalf("resumes within the interval = %d, want 1", calls)
	}

	// Once the interval has passed, the next exit resumes again.
	markResumeSendsRan(h, time.Now().Add(-parkedResumeMinInterval-time.Minute))
	st.NoteRefusal()
	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("full beat after the interval failed")
	}
	if calls, tasks := rc.snapshot(); calls != 2 || len(tasks) == 0 {
		t.Fatalf("resumes after the interval = %d (tasks %v), want 2", calls, tasks)
	}
}

// markResumeSendsRan records every resume send as run at at, none pending.
func markResumeSendsRan(h *Heartbeat, at time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, name := range []string{"inventory", "hardware inventory", "patch inventory", "reliability"} {
		h.parkedResumePending[name] = false
		h.parkedResumeRanAt[name] = at
	}
}

// Callers of loopReady that log or return the reason name the parked state,
// not a Retry-After, while the device is parked.
func TestLoopRefusalReasonNamesTheParkedState(t *testing.T) {
	rs := newRouteServer(t)
	h, st, _ := parkedTestHeartbeat(t, rs)
	if got := h.loopRefusalReason(); got != "deferred by the server's Retry-After" {
		t.Fatalf("not parked: reason = %q", got)
	}
	st.ObserveBeat(true)
	if got := h.loopRefusalReason(); got != "the device is parked awaiting assignment" {
		t.Fatalf("parked: reason = %q", got)
	}
}

// A sender skipped because the device is parked still reads as ErrDeferred to
// every caller, but its text names the parked state for the callers that log
// it (time sync, wake status).
func TestDeferredErrNamesTheParkedState(t *testing.T) {
	rs := newRouteServer(t)
	h, st, _ := parkedTestHeartbeat(t, rs)
	if err := h.deferredErr(); err != ErrDeferred {
		t.Fatalf("not parked: %v, want ErrDeferred", err)
	}
	st.ObserveBeat(true)
	err := h.deferredErr()
	if !errors.Is(err, ErrDeferred) {
		t.Fatalf("parked: %v does not match ErrDeferred", err)
	}
	if want := "not sent: the device is parked awaiting assignment"; err.Error() != want {
		t.Fatalf("parked: %q, want %q", err.Error(), want)
	}
	if !errors.Is(fmt.Errorf("time-status: %w", err), errParkedDeferral) {
		t.Fatal("a wrapped parked deferral is not recognised")
	}
}

// The resume sends run up to the startup stagger after the resume stamped
// their gates. A device parked again in that window has every send refused;
// the stamps and the hourly bound must not survive that, or a reassignment
// within the hour would skip the resume and hardware inventory would wait for
// its 24-hour gate.
func TestParkedResumeRefusedWhileReparkedIsNotSpent(t *testing.T) {
	rs := newRouteServer(t)
	const beat = "/api/v1/agents/agent-1/heartbeat"
	rs.answer(beat, beatBody(true))
	h, st, rc := parkedTestHeartbeat(t, rs)
	h.mu.Lock()
	before := struct{ inventory, hardware, patch time.Time }{h.lastInventoryUpdate, h.lastHardwareUpdate, h.lastPatchUpdate}
	h.mu.Unlock()

	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("parked beat failed")
	}
	rs.answer(beat, beatBody(false))
	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("full beat failed")
	}
	if calls, _ := rc.snapshot(); calls != 1 {
		t.Fatalf("resumes after assignment = %d, want 1", calls)
	}

	// Parked again before the staggered sends run: each is refused.
	if ev := st.NoteRefusal(); ev.Transition != parked.Entered {
		t.Fatalf("refusal did not re-park: %v", ev.Transition)
	}
	hitsBefore := rs.total.Load()
	rc.runLast()
	if n := rs.total.Load() - hitsBefore; n != 0 {
		t.Fatalf("requests from resume sends while parked = %d, want 0", n)
	}
	h.mu.Lock()
	after := struct{ inventory, hardware, patch time.Time }{h.lastInventoryUpdate, h.lastHardwareUpdate, h.lastPatchUpdate}
	h.mu.Unlock()
	if after != before {
		t.Fatalf("gates after a refused resume = %+v, want them put back to %+v", after, before)
	}

	// Reassigned within the hour: the resume runs again.
	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("full beat after re-parking failed")
	}
	if calls, tasks := rc.snapshot(); calls != 2 || len(tasks) == 0 {
		t.Fatalf("resumes after reassignment = %d (tasks %v), want 2", calls, tasks)
	}
}

// runNamed runs the last resume's captured task called name, as the stagger
// would. It reports whether there was one.
func (rc *resumeCapture) runNamed(name string) bool {
	rc.mu.Lock()
	var run func()
	for i, n := range rc.tasks {
		if n == name {
			run = rc.runs[i]
		}
	}
	rc.mu.Unlock()
	if run == nil {
		return false
	}
	run()
	return true
}

// A server whose beat says "not parked" while its routes refuse: the resume's
// hardware send scans, its PUT is refused and parks the device, and the next
// full beat leaves again. The hourly bound must hold across that cycle, or
// every park/unpark would run a full hardware scan. The refused send still
// puts its stamp back, so the regular cadence owns the next attempt.
func TestParkedResumeRefusedByItsOwnSendKeepsTheHourlyBound(t *testing.T) {
	rs := newRouteServer(t)
	const beat = "/api/v1/agents/agent-1/heartbeat"
	const hardware = "/api/v1/agents/agent-1/hardware"
	rs.answer(beat, beatBody(true))
	rs.answer(hardware, parkedRefusal)
	h, st, rc := parkedTestHeartbeat(t, rs)
	var scans atomic.Int32
	h.hardwareCollectFn = func() (*collectors.HardwareInfo, error) {
		scans.Add(1)
		return &collectors.HardwareInfo{}, nil
	}
	h.memoryCollectFn = func() (*collectors.MemoryInfo, error) { return nil, errors.New("not collected in this test") }
	h.mu.Lock()
	hardwareBefore := h.lastHardwareUpdate
	h.mu.Unlock()

	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("parked beat failed")
	}
	rs.answer(beat, beatBody(false))

	// Five cycles of: full beat (leaves parked, maybe resumes), then the
	// resume's hardware send, whose refusal parks the device again.
	for i := range 5 {
		if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
			t.Fatalf("full beat %d failed", i)
		}
		if st.Parked() {
			t.Fatalf("still parked after full beat %d", i)
		}
		if calls, _ := rc.snapshot(); calls == i+1 {
			if !rc.runNamed("hardware inventory") {
				t.Fatalf("resume %d has no hardware task", i)
			}
			if !st.Parked() {
				t.Fatalf("cycle %d: the refused hardware PUT did not park the device", i)
			}
		} else {
			// No new resume: park by refusal, as the regular sends would.
			if ev := st.NoteRefusal(); ev.Transition != parked.Entered {
				t.Fatalf("cycle %d: refusal did not re-park: %v", i, ev.Transition)
			}
		}
	}
	if calls, _ := rc.snapshot(); calls != 1 {
		t.Fatalf("resumes within the hour = %d, want 1", calls)
	}
	if n := scans.Load(); n != 1 {
		t.Fatalf("hardware scans within the hour = %d, want 1", n)
	}
	if n := rs.count(hardware); n != 1 {
		t.Fatalf("hardware PUTs within the hour = %d, want 1", n)
	}
	h.mu.Lock()
	hardwareAfter := h.lastHardwareUpdate
	h.mu.Unlock()
	if !hardwareAfter.Equal(hardwareBefore) {
		t.Fatalf("hardware gate = %v, want it put back to %v", hardwareAfter, hardwareBefore)
	}

	// The bound is per hour: once it has passed, the next exit resumes.
	markResumeSendsRan(h, time.Now().Add(-parkedResumeMinInterval-time.Minute))
	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("full beat after the interval failed")
	}
	if calls, _ := rc.snapshot(); calls != 2 {
		t.Fatalf("resumes after the interval = %d, want 2", calls)
	}
}

// named returns the last resume's captured task called name, or nil.
func (rc *resumeCapture) named(name string) func() {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	for i, n := range rc.tasks {
		if n == name {
			return rc.runs[i]
		}
	}
	return nil
}

// refusedHardwareHeartbeat is a parked heartbeat whose server's beat now says
// "not parked" while the hardware route refuses. scans counts hardware scans;
// onScan, when set, runs inside each one.
func refusedHardwareHeartbeat(t *testing.T) (h *Heartbeat, st *parked.State, rc *resumeCapture, rs *routeServer, scans *atomic.Int32, onScan *func()) {
	t.Helper()
	rs = newRouteServer(t)
	const beat = "/api/v1/agents/agent-1/heartbeat"
	rs.answer(beat, beatBody(true))
	rs.answer("/api/v1/agents/agent-1/hardware", parkedRefusal)
	h, st, rc = parkedTestHeartbeat(t, rs)
	scans, onScan = new(atomic.Int32), new(func())
	h.hardwareCollectFn = func() (*collectors.HardwareInfo, error) {
		scans.Add(1)
		if *onScan != nil {
			(*onScan)()
		}
		return &collectors.HardwareInfo{}, nil
	}
	h.memoryCollectFn = func() (*collectors.MemoryInfo, error) { return nil, errors.New("not collected in this test") }
	fullBeat(t, h)
	rs.answer(beat, beatBody(false))
	return h, st, rc, rs, scans, onScan
}

func fullBeat(t *testing.T, h *Heartbeat) {
	t.Helper()
	if !h.postHeartbeat(h.serverURL(), &HeartbeatPayload{Status: "ok"}) {
		t.Fatal("beat failed")
	}
}

// A resume's tasks can outlive the next park/unpark: a leftover hardware task
// of an earlier resume runs after a later one started, and its refusal parks
// the device again before the later one's tasks fire. Repeated, that must
// still be one hardware scan an hour.
func TestParkedResumeLeftoverTaskKeepsTheHourlyBound(t *testing.T) {
	h, st, rc, rs, scans, _ := refusedHardwareHeartbeat(t)
	fullBeat(t, h) // resume A
	for i := range 5 {
		leftover := rc.named("hardware inventory")
		skipped := rc.named("patch inventory")
		// Another route is refused before the tasks fire; one fires parked.
		st.NoteRefusal()
		if skipped == nil {
			t.Fatalf("cycle %d: the skipped patch send is not due again", i)
		}
		skipped()
		fullBeat(t, h) // the next resume starts
		// Then the earlier resume's hardware task fires, not parked.
		if leftover != nil {
			leftover()
			if !st.Parked() {
				t.Fatalf("cycle %d: the refused hardware PUT did not park the device", i)
			}
		} else {
			st.NoteRefusal()
		}
		if skipped = rc.named("patch inventory"); skipped != nil {
			skipped()
		}
		fullBeat(t, h)
	}
	if n := scans.Load(); n != 1 {
		t.Fatalf("hardware scans within the hour = %d, want 1", n)
	}
	if n := rs.count("/api/v1/agents/agent-1/hardware"); n != 1 {
		t.Fatalf("hardware PUTs within the hour = %d, want 1", n)
	}
}

// The same with the hardware scan already under way when a sibling is skipped
// and the next resume starts.
func TestParkedResumeInFlightSendKeepsTheHourlyBound(t *testing.T) {
	h, st, rc, _, scans, onScan := refusedHardwareHeartbeat(t)
	h.mu.Lock()
	before := h.lastHardwareUpdate
	h.mu.Unlock()
	fullBeat(t, h)
	*onScan = func() {
		skipped := rc.named("patch inventory")
		st.NoteRefusal()
		if skipped != nil {
			skipped()
		}
		fullBeat(t, h) // the next resume starts while this scan runs
	}
	for range 5 {
		if hardware := rc.named("hardware inventory"); hardware != nil {
			hardware()
		}
		if !st.Parked() {
			st.NoteRefusal()
		}
		if skipped := rc.named("patch inventory"); skipped != nil {
			skipped()
		}
		fullBeat(t, h)
	}
	if n := scans.Load(); n != 1 {
		t.Fatalf("hardware scans within the hour = %d, want 1", n)
	}
	h.mu.Lock()
	after := h.lastHardwareUpdate
	h.mu.Unlock()
	if !after.Equal(before) {
		t.Fatalf("hardware gate = %v, want it put back to %v", after, before)
	}
}

// A send refused while parked whose device is released before it returns
// still puts its stamp back: the state after the send is "not parked", but
// nothing was delivered and no resume repeats it within the hour.
func TestParkedResumeSendReleasedBeforeItReturnsPutsItsStampBack(t *testing.T) {
	h, st, rc, _, _, _ := refusedHardwareHeartbeat(t)
	h.mu.Lock()
	before := h.lastHardwareUpdate
	h.mu.Unlock()
	fullBeat(t, h)
	// Parked and released again during the send, which then ends without a
	// request, so that the device is not parked when it returns.
	h.hardwareCollectFn = func() (*collectors.HardwareInfo, error) {
		st.NoteRefusal()
		fullBeat(t, h)
		return nil, errors.New("no hardware in this test")
	}
	rc.named("hardware inventory")()
	if st.Parked() {
		t.Fatal("parked after the send; the test wants it released")
	}
	h.mu.Lock()
	after := h.lastHardwareUpdate
	h.mu.Unlock()
	if !after.Equal(before) {
		t.Fatalf("hardware gate = %v, want it put back to %v", after, before)
	}
}

// Two overlapping resumes, every send skipped: the gates end where they were
// before the first one, not on the first one's stamp, which nothing sent.
func TestParkedResumeOverlapRestoresTheOriginalGates(t *testing.T) {
	h, st, rc, _, _, _ := refusedHardwareHeartbeat(t)
	type gates struct{ hardware, patch, retry time.Time }
	read := func() gates {
		h.mu.Lock()
		defer h.mu.Unlock()
		return gates{h.lastHardwareUpdate, h.lastPatchUpdate, h.nextPatchRetryAt}
	}
	stale := time.Now().Add(-48 * time.Hour)
	h.mu.Lock()
	h.lastHardwareUpdate, h.lastPatchUpdate, h.nextPatchRetryAt = stale, stale, stale.Add(time.Hour)
	h.mu.Unlock()
	before := read()

	fullBeat(t, h) // resume A
	hardwareA, patchA := rc.named("hardware inventory"), rc.named("patch inventory")
	st.NoteRefusal()
	patchA()
	fullBeat(t, h) // resume B, with A's hardware task still pending
	hardwareB, patchB := rc.named("hardware inventory"), rc.named("patch inventory")
	if patchB == nil {
		t.Fatal("the skipped patch send is not due at the next resume")
	}
	if hardwareB != nil {
		t.Error("resume B scheduled the hardware send A still has pending")
	}
	st.NoteRefusal()
	hardwareA()
	patchB()
	if hardwareB != nil {
		hardwareB()
	}
	if after := read(); after != before {
		t.Fatalf("gates after two skipped resumes = %+v, want %+v", after, before)
	}
}

// A clock set back must not hold a bound until it catches up.
func TestParkedIntervalsSurviveAClockSetBack(t *testing.T) {
	now := time.Now().Round(0) // wall clock only
	for name, tc := range map[string]struct {
		last time.Time
		want bool
	}{
		"never":         {time.Time{}, true},
		"within":        {now.Add(-59 * time.Minute), false},
		"elapsed":       {now.Add(-time.Hour), true},
		"in the future": {now.Add(48 * time.Hour), true},
	} {
		if got := parkedIntervalElapsed(now, tc.last, time.Hour); got != tc.want {
			t.Errorf("%s: elapsed = %v, want %v", name, got, tc.want)
		}
	}
	h := &Heartbeat{parkedState: parked.New()}
	h.parkedState.ObserveBeat(true)
	if !h.parkedSelfRenewAllowed(now.Add(48*time.Hour)) || !h.parkedSelfRenewAllowed(now) {
		t.Fatal("parked renewal refused after the clock was set back")
	}
}
