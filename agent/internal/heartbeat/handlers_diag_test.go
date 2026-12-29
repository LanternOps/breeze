package heartbeat

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"math"
	"runtime"
	"runtime/pprof"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/wire"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

// newTestHeartbeatForDiag returns a minimal Heartbeat for exercising
// handleCapturePprof and clears the package-level capture throttle so each
// test starts with a fresh rate-limit slot.
func newTestHeartbeatForDiag(t *testing.T) *Heartbeat {
	t.Helper()
	resetCapturePprofThrottle()
	t.Cleanup(resetCapturePprofThrottle)
	pool := workerpool.New(1, 1)
	t.Cleanup(func() { pool.Shutdown(context.Background()) })
	return &Heartbeat{pool: pool}
}

// decodeDiagResult parses the JSON payload NewSuccessResult marshals into
// Stdout.
func decodeDiagResult(t *testing.T, stdout string) map[string]any {
	t.Helper()
	var result map[string]any
	if err := json.Unmarshal([]byte(stdout), &result); err != nil {
		t.Fatalf("result stdout is not valid JSON: %v", err)
	}
	return result
}

// assertValidPprofBlob base64-decodes the named field and checks it looks
// like a debug=0 runtime/pprof profile (gzip-compressed protobuf, magic
// bytes 0x1f 0x8b).
func assertValidPprofBlob(t *testing.T, result map[string]any, field string) {
	t.Helper()
	b64, ok := result[field].(string)
	if !ok || b64 == "" {
		t.Fatalf("%s missing or not a string", field)
	}
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		t.Fatalf("%s is not valid base64: %v", field, err)
	}
	if len(raw) < 2 || raw[0] != 0x1f || raw[1] != 0x8b {
		t.Fatalf("%s does not start with gzip magic bytes (got % x)", field, raw[:min(2, len(raw))])
	}
}

func TestHandleCapturePprofDefaultCapturesBoth(t *testing.T) {
	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{ID: "c1", Type: "capture_pprof"})
	if res.Status != "completed" {
		t.Fatalf("status = %q (error: %q), want completed", res.Status, res.Error)
	}
	result := decodeDiagResult(t, res.Stdout)
	assertValidPprofBlob(t, result, "heapProfileBase64")
	assertValidPprofBlob(t, result, "goroutineProfileBase64")
	assertValidPprofBlob(t, result, "goroutineleakProfileBase64")
	if _, present := result["cpuProfileBase64"]; present {
		t.Error("cpuProfileBase64 should not be present for profile=all")
	}

	if _, ok := result["capturedAt"].(string); !ok {
		t.Error("capturedAt missing")
	}
	rt, ok := result["runtime"].(map[string]any)
	if !ok {
		t.Fatal("runtime stats snapshot missing")
	}
	if goroutines, _ := rt["goroutines"].(float64); goroutines < 1 {
		t.Errorf("runtime.goroutines = %v, want >= 1", rt["goroutines"])
	}
}

func TestHandleCapturePprofHeapOnly(t *testing.T) {
	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{
		ID: "c2", Type: "capture_pprof",
		Payload: map[string]any{"profile": "heap"},
	})
	if res.Status != "completed" {
		t.Fatalf("status = %q (error: %q), want completed", res.Status, res.Error)
	}
	result := decodeDiagResult(t, res.Stdout)
	assertValidPprofBlob(t, result, "heapProfileBase64")
	if _, present := result["goroutineProfileBase64"]; present {
		t.Error("goroutineProfileBase64 should not be present for profile=heap")
	}
}

func TestHandleCapturePprofGoroutineOnly(t *testing.T) {
	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{
		ID: "c3", Type: "capture_pprof",
		Payload: map[string]any{"profile": "goroutine"},
	})
	if res.Status != "completed" {
		t.Fatalf("status = %q (error: %q), want completed", res.Status, res.Error)
	}
	result := decodeDiagResult(t, res.Stdout)
	assertValidPprofBlob(t, result, "goroutineProfileBase64")
	if _, present := result["heapProfileBase64"]; present {
		t.Error("heapProfileBase64 should not be present for profile=goroutine")
	}
}

func TestHandleCapturePprofRejectsUnknownProfile(t *testing.T) {
	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{
		ID: "c4", Type: "capture_pprof",
		Payload: map[string]any{"profile": "bogus"},
	})
	if res.Status != "failed" {
		t.Fatalf("status = %q, want failed for unknown profile", res.Status)
	}
	if !strings.Contains(res.Error, "must be heap, goroutine, goroutineleak, cpu, or all") {
		t.Errorf("error = %q, want the accepted-profile list", res.Error)
	}
}

func TestHandleCapturePprofSizeCap(t *testing.T) {
	orig := maxProfileBytes
	maxProfileBytes = 1 // every real profile exceeds one byte
	defer func() { maxProfileBytes = orig }()

	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{ID: "c5", Type: "capture_pprof"})
	if res.Status != "failed" {
		t.Fatalf("status = %q, want failed when profile exceeds size cap", res.Status)
	}
	if res.Error == "" {
		t.Error("expected size-cap error message")
	}
}

func TestHandleCapturePprofRejectsNonStringProfile(t *testing.T) {
	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{
		ID: "c6", Type: "capture_pprof",
		Payload: map[string]any{"profile": 123},
	})
	if res.Status != "failed" {
		t.Fatalf("status = %q, want failed for non-string profile", res.Status)
	}
	if res.Error == "" {
		t.Error("expected a descriptive error for a non-string profile")
	}
}

// TestHandleCapturePprofIncludesWedgeGauges verifies the runtime snapshot in
// the capture result carries the worker-pool wedge gauges — i.e. that the
// handler goes through h.collectAgentRuntime, not the raw collector, which
// would report a permanently-plausible 0/0 (#2422).
func TestHandleCapturePprofIncludesWedgeGauges(t *testing.T) {
	h := newTestHeartbeatForDiag(t)
	// One command that started an hour ago with a 1s watchdog tier:
	// in flight AND overdue at capture time.
	key := h.trackInFlight(time.Now().Add(-time.Hour), time.Second)
	defer h.untrackInFlight(key)

	res := handleCapturePprof(h, Command{
		ID: "g1", Type: "capture_pprof",
		Payload: map[string]any{"profile": "goroutine"},
	})
	if res.Status != "completed" {
		t.Fatalf("status = %q (error: %q), want completed", res.Status, res.Error)
	}
	result := decodeDiagResult(t, res.Stdout)
	rt, ok := result["runtime"].(map[string]any)
	if !ok {
		t.Fatal("runtime stats snapshot missing")
	}
	if got, _ := rt["commandsInFlight"].(float64); got != 1 {
		t.Errorf("runtime.commandsInFlight = %v, want 1", rt["commandsInFlight"])
	}
	if got, _ := rt["commandsOverdue"].(float64); got != 1 {
		t.Errorf("runtime.commandsOverdue = %v, want 1", rt["commandsOverdue"])
	}
}

// TestHandleCapturePprofThrottled verifies back-to-back captures are
// rate-limited (each heap/all capture forces a stop-the-world GC) and that
// the slot frees up once the interval elapses.
func TestHandleCapturePprofThrottled(t *testing.T) {
	h := newTestHeartbeatForDiag(t)

	res := handleCapturePprof(h, Command{
		ID: "t1", Type: "capture_pprof",
		Payload: map[string]any{"profile": "goroutine"},
	})
	if res.Status != "completed" {
		t.Fatalf("first capture: status = %q (error: %q), want completed", res.Status, res.Error)
	}

	res = handleCapturePprof(h, Command{
		ID: "t2", Type: "capture_pprof",
		Payload: map[string]any{"profile": "goroutine"},
	})
	if res.Status != "failed" {
		t.Fatalf("second capture inside the interval: status = %q, want failed", res.Status)
	}
	if !strings.Contains(res.Error, "rate-limited") {
		t.Errorf("rate-limit rejection error = %q, want it to mention rate-limited", res.Error)
	}

	// Shrink the interval below the elapsed time — the slot must free up.
	prev := setCapturePprofMinInterval(time.Nanosecond)
	t.Cleanup(func() { setCapturePprofMinInterval(prev) })
	time.Sleep(time.Millisecond)

	res = handleCapturePprof(h, Command{
		ID: "t3", Type: "capture_pprof",
		Payload: map[string]any{"profile": "goroutine"},
	})
	if res.Status != "completed" {
		t.Fatalf("capture after interval elapsed: status = %q (error: %q), want completed", res.Status, res.Error)
	}
}

// TestCapturePprofTryAcquireConcurrent verifies that overlapping pool
// workers racing for one capture slot yield exactly one winner — the burst
// scenario (#2422: up to 10 concurrent queued captures) the throttle exists
// to prevent. Mirrors TestHeartbeatWatchdogTryAcquireDumpConcurrent; the CAS
// loop is a separate copy, so the watchdog's test does not cover it.
func TestCapturePprofTryAcquireConcurrent(t *testing.T) {
	resetCapturePprofThrottle()
	t.Cleanup(resetCapturePprofThrottle)

	now := time.Now()
	const n = 32
	var winners atomic.Int64
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if capturePprofTryAcquire(now, time.Hour) {
				winners.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()

	if got := winners.Load(); got != 1 {
		t.Fatalf("expected exactly 1 winner among %d concurrent acquisitions, got %d", n, got)
	}
}

// TestCapturePprofTryAcquireInterval pins the interval boundary semantics
// with injected times (no sleeps).
func TestCapturePprofTryAcquireInterval(t *testing.T) {
	resetCapturePprofThrottle()
	t.Cleanup(resetCapturePprofThrottle)

	base := time.Now()
	interval := 30 * time.Second

	if !capturePprofTryAcquire(base, interval) {
		t.Fatal("first acquisition must succeed")
	}
	if capturePprofTryAcquire(base.Add(interval-time.Nanosecond), interval) {
		t.Fatal("acquisition 1ns before the interval elapses must be rejected")
	}
	if !capturePprofTryAcquire(base.Add(interval), interval) {
		t.Fatal("acquisition exactly at the interval must succeed")
	}
}

// TestHandleCapturePprofValidationDoesNotConsumeSlot verifies a malformed
// payload is rejected without burning the capture rate-limit slot.
func TestHandleCapturePprofValidationDoesNotConsumeSlot(t *testing.T) {
	h := newTestHeartbeatForDiag(t)

	res := handleCapturePprof(h, Command{
		ID: "v1", Type: "capture_pprof",
		Payload: map[string]any{"profile": "bogus"},
	})
	if res.Status != "failed" {
		t.Fatalf("invalid profile: status = %q, want failed", res.Status)
	}

	res = handleCapturePprof(h, Command{
		ID: "v2", Type: "capture_pprof",
		Payload: map[string]any{"profile": "goroutine"},
	})
	if res.Status != "completed" {
		t.Fatalf("valid capture after validation failure: status = %q (error: %q), want completed", res.Status, res.Error)
	}
}

// TestHeartbeatPayloadAgentRuntimeWireKey pins the OUTER wire key of the
// runtime gauges. The API heartbeatSchema matches on the literal
// "agentRuntime" (apps/api/src/routes/agents/schemas.ts) with .optional(), so
// renaming the struct tag — or dropping the assignment in sendHeartbeat —
// would silently darken the gauges fleet-wide while every other test on both
// sides stayed green.
func TestHeartbeatPayloadAgentRuntimeWireKey(t *testing.T) {
	withStats, err := json.Marshal(HeartbeatPayload{
		Status:       "ok",
		AgentRuntime: collectors.CollectRuntimeStats(),
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(withStats, &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if _, ok := m["agentRuntime"]; !ok {
		t.Error(`payload with AgentRuntime set must serialize an "agentRuntime" key`)
	}

	withoutStats, err := json.Marshal(HeartbeatPayload{Status: "ok"})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	m = map[string]any{}
	if err := json.Unmarshal(withoutStats, &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if _, ok := m["agentRuntime"]; ok {
		t.Error("nil AgentRuntime must be omitted (omitempty) so old-server compat is preserved")
	}
}

// setCapturePprofCPUDuration overrides the CPU capture window and restores it
// on cleanup.
func setCapturePprofCPUDuration(t testing.TB, d time.Duration) {
	t.Helper()
	prev := capturePprofCPUDurationNs.Swap(int64(d))
	t.Cleanup(func() { capturePprofCPUDurationNs.Store(prev) })
}

// The CPU tests deliberately skip t.Parallel(): only one CPU profile can run
// per process.

func TestHandleCapturePprofCPUOnly(t *testing.T) {
	setCapturePprofCPUDuration(t, 50*time.Millisecond)
	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{
		ID: "cpu1", Type: "capture_pprof",
		Payload: map[string]any{"profile": "cpu"},
	})
	if res.Status != "completed" {
		t.Fatalf("status = %q (error: %q), want completed", res.Status, res.Error)
	}
	result := decodeDiagResult(t, res.Stdout)
	assertValidPprofBlob(t, result, "cpuProfileBase64")
	if n, _ := result["cpuProfileBytes"].(float64); n <= 0 {
		t.Errorf("cpuProfileBytes = %v, want > 0", result["cpuProfileBytes"])
	}
	for _, k := range []string{"heapProfileBase64", "goroutineProfileBase64", "goroutineleakProfileBase64"} {
		if _, present := result[k]; present {
			t.Errorf("%s should not be present for profile=cpu", k)
		}
	}
}

func TestHandleCapturePprofCPUBusy(t *testing.T) {
	setCapturePprofCPUDuration(t, 50*time.Millisecond)
	if err := pprof.StartCPUProfile(io.Discard); err != nil {
		t.Fatalf("StartCPUProfile: %v", err)
	}
	defer pprof.StopCPUProfile()

	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{
		ID: "cpu2", Type: "capture_pprof",
		Payload: map[string]any{"profile": "cpu"},
	})
	if res.Status != "failed" {
		t.Fatalf("status = %q, want failed while a CPU profile is running", res.Status)
	}
	if !strings.Contains(res.Error, "CPU profile already running") {
		t.Errorf("error = %q, want it to mention the running CPU profile", res.Error)
	}
}

func TestHandleCapturePprofCPUCancelledMidCapture(t *testing.T) {
	setCapturePprofCPUDuration(t, time.Hour)
	h := newTestHeartbeatForDiag(t)

	done := make(chan tools.CommandResult, 1)
	h.pool.Submit(func() {
		done <- handleCapturePprof(h, Command{ID: "cpu5", Type: "capture_pprof", Payload: map[string]any{"profile": "cpu"}})
	})

	// Wait until the capture is blocked in its sampling window.
	buf := make([]byte, 1<<20)
	sampling := func() bool {
		for g := range strings.SplitSeq(string(buf[:runtime.Stack(buf, true)]), "\n\n") {
			if strings.Contains(g, "[select") && strings.Contains(g, "heartbeat.captureCPUProfile(") {
				return true
			}
		}
		return false
	}
	for deadline := time.Now().Add(5 * time.Second); !sampling(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("capture never started sampling")
		}
	}
	// The shutdown sequence agentapp runs.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	h.StopAcceptingCommands()
	h.DrainAndWait(ctx)

	select {
	case res := <-done:
		if res.Status != "failed" || !strings.Contains(res.Error, "cancelled") {
			t.Fatalf("status = %q, error = %q, want a failed cancelled capture", res.Status, res.Error)
		}
	default:
		t.Fatal("shutdown drain did not cancel the capture")
	}
	if err := pprof.StartCPUProfile(io.Discard); err != nil {
		t.Fatalf("StartCPUProfile after cancel: %v", err)
	}
	pprof.StopCPUProfile()
}

func TestHandleCapturePprofCPUSizeCap(t *testing.T) {
	setCapturePprofCPUDuration(t, 50*time.Millisecond)
	orig := maxProfileBytes
	maxProfileBytes = 1
	defer func() { maxProfileBytes = orig }()

	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{
		ID: "cpu3", Type: "capture_pprof",
		Payload: map[string]any{"profile": "cpu"},
	})
	if res.Status != "failed" {
		t.Fatalf("status = %q, want failed when CPU profile exceeds size cap", res.Status)
	}
	if !strings.Contains(res.Error, "exceeds the 1 byte result cap") {
		t.Errorf("error = %q, want size-cap message", res.Error)
	}
}

func TestHandleCapturePprofGoroutineLeakOnly(t *testing.T) {
	if pprof.Lookup("goroutineleak") == nil {
		t.Fatal("goroutineleak profile not available in this Go toolchain")
	}
	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{
		ID: "gl1", Type: "capture_pprof",
		Payload: map[string]any{"profile": "goroutineleak"},
	})
	if res.Status != "completed" {
		t.Fatalf("status = %q (error: %q), want completed", res.Status, res.Error)
	}
	result := decodeDiagResult(t, res.Stdout)
	assertValidPprofBlob(t, result, "goroutineleakProfileBase64")
	for _, k := range []string{"heapProfileBase64", "goroutineProfileBase64", "cpuProfileBase64"} {
		if _, present := result[k]; present {
			t.Errorf("%s should not be present for profile=goroutineleak", k)
		}
	}
}

// TestHandleCapturePprofAllFitsResultBudget verifies "all" stays inside the
// command result budget when every profile it carries hits maxProfileBytes,
// so adding a profile to "all" cannot silently push it past the server cap.
func TestHandleCapturePprofAllFitsResultBudget(t *testing.T) {
	res := handleCapturePprof(newTestHeartbeatForDiag(t), Command{ID: "all", Type: "capture_pprof"})
	if res.Status != "completed" {
		t.Fatalf("status = %q (error: %q), want completed", res.Status, res.Error)
	}
	worst := len(res.Stdout)
	for k, v := range decodeDiagResult(t, res.Stdout) {
		if strings.HasSuffix(k, "ProfileBase64") {
			worst += base64.StdEncoding.EncodedLen(maxProfileBytes) - len(v.(string))
		}
	}
	if worst > wire.CommandResultBudget {
		t.Fatalf("worst-case all result is %d bytes, over the %d byte budget", worst, wire.CommandResultBudget)
	}
}

// TestHandleCapturePprofIntervalRunsFromFinish verifies the slot is held while
// a capture runs and the interval restarts when it finishes.
func TestHandleCapturePprofIntervalRunsFromFinish(t *testing.T) {
	h := newTestHeartbeatForDiag(t)
	cpu := 100 * time.Millisecond
	setCapturePprofCPUDuration(t, cpu)

	start := time.Now()
	done := make(chan string, 1)
	go func() {
		done <- handleCapturePprof(h, Command{ID: "cpu", Type: "capture_pprof", Payload: map[string]any{"profile": "cpu"}}).Status
	}()
	for deadline := time.Now().Add(time.Second); capturePprofLastNs.Load() != math.MaxInt64; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("slot was never held during the cpu capture")
		}
	}
	if res := handleCapturePprof(h, Command{ID: "g", Type: "capture_pprof", Payload: map[string]any{"profile": "goroutine"}}); !strings.Contains(res.Error, "rate-limited") {
		t.Fatalf("capture during a cpu capture: status = %q (error: %q), want rate-limited", res.Status, res.Error)
	}
	if status := <-done; status != "completed" {
		t.Fatalf("cpu capture status = %q, want completed", status)
	}
	if last := capturePprofLastNs.Load(); last < start.Add(cpu).UnixNano() {
		t.Fatalf("slot stamped at %d, want at or after the capture finished (>= %d)", last, start.Add(cpu).UnixNano())
	}
}
