package heartbeat

// On-demand runtime diagnostics (#2389). capture_pprof captures heap, goroutine,
// goroutineleak and/or CPU profiles in-process and returns them base64-encoded in the command
// result. There is deliberately NO pprof HTTP listener: the agent is a root
// daemon and must expose nothing reachable off-box, so the signed/queued
// command path is the only trigger.

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"runtime"
	"runtime/pprof"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// maxProfileBytes caps a single captured profile's raw size. Profiles are
// sampled/compact — typically well under 1 MB even for large processes. The
// worst case is "all": three 1 MiB profiles are ~4.19 MB base64, inside the
// wire.CommandResultBudget for stdout (TestHandleCapturePprofAllFitsResultBudget
// guards it). Var (not const) so tests can exercise the cap without allocating
// a gigantic heap.
var maxProfileBytes = 1 << 20

// capturePprofMinIntervalNs rate-limits captures. capture_pprof is a
// server-queued command (up to 10 concurrent, 100 queued) and every heap/all
// capture forces a stop-the-world runtime.GC(), so without a floor a burst of
// queued captures degenerates into back-to-back GC pauses (#2422). Same
// pattern as the heartbeat watchdog dump throttle (#2392). The interval runs
// from when the last capture finished. Atomic so tests can shrink it.
var capturePprofMinIntervalNs atomic.Int64

// capturePprofLastNs is the unix-nano timestamp of the last admitted capture
// (0 = never), or math.MaxInt64 while one is running.
var capturePprofLastNs atomic.Int64

// capturePprofCPUDurationNs is how long a cpu capture samples. Atomic so
// tests can shrink it.
var capturePprofCPUDurationNs atomic.Int64

func init() {
	capturePprofMinIntervalNs.Store(int64(30 * time.Second))
	capturePprofCPUDurationNs.Store(int64(30 * time.Second))
}

// capturePprofMinInterval returns the current minimum interval between
// admitted captures.
func capturePprofMinInterval() time.Duration {
	return time.Duration(capturePprofMinIntervalNs.Load())
}

// setCapturePprofMinInterval overrides the capture rate-limit interval and
// returns the previous value. Intended for tests.
func setCapturePprofMinInterval(d time.Duration) time.Duration {
	return time.Duration(capturePprofMinIntervalNs.Swap(int64(d)))
}

// resetCapturePprofThrottle clears the cross-invocation rate-limit state.
// Intended for tests.
func resetCapturePprofThrottle() {
	capturePprofLastNs.Store(0)
}

// capturePprofTryAcquire reports whether a capture may run now, atomically
// claiming the slot if so. Safe for concurrent handler invocations
// (overlapping pool workers race for one slot). The slot is consumed even if
// the capture itself later fails — acceptable, because the expensive part
// (runtime.GC + profile serialization) may already have run by then.
func capturePprofTryAcquire(now time.Time, interval time.Duration) bool {
	for {
		last := capturePprofLastNs.Load()
		if last != 0 && now.UnixNano()-last < int64(interval) {
			return false
		}
		if capturePprofLastNs.CompareAndSwap(last, now.UnixNano()) {
			return true
		}
	}
}

func handleCapturePprof(h *Heartbeat, cmd Command) tools.CommandResult {
	// Strict payload validation: key absent → default "all"; key present but
	// not a string → error (don't let a malformed payload silently force a
	// GC + double capture the caller never asked for).
	profile := "all"
	if raw, ok := cmd.Payload["profile"]; ok {
		s, isString := raw.(string)
		if !isString {
			return tools.CommandResult{
				Status: "failed",
				Error:  fmt.Sprintf("profile must be a string, got %T", raw),
			}
		}
		profile = s
	}

	var wantHeap, wantGoroutine, wantLeak, wantCPU bool
	switch profile {
	case "all": // cpu is excluded: it blocks for the sampling window
		wantHeap, wantGoroutine, wantLeak = true, true, true
	case "heap":
		wantHeap = true
	case "goroutine":
		wantGoroutine = true
	case "goroutineleak":
		wantLeak = true
	case "cpu":
		wantCPU = true
	default:
		return tools.CommandResult{
			Status: "failed",
			Error:  fmt.Sprintf("invalid profile %q: must be heap, goroutine, goroutineleak, cpu, or all", profile),
		}
	}

	// Rate-limit only after payload validation, so a malformed request is
	// rejected on its own merits without burning the capture slot.
	now := time.Now()
	if interval := capturePprofMinInterval(); !capturePprofTryAcquire(now, interval) {
		return tools.CommandResult{
			Status: "failed",
			Error: fmt.Sprintf(
				"capture_pprof rate-limited: a capture is running, or the previous one finished less than %s ago (heap and goroutineleak captures force a stop-the-world GC); retry later",
				interval),
		}
	}
	// Hold the slot while the capture runs, then restart the interval when it
	// finishes, so a request cannot slip in while a cpu capture is still
	// stopping and fail with "CPU profile already running".
	capturePprofLastNs.Store(math.MaxInt64)
	defer func() { capturePprofLastNs.Store(time.Now().UnixNano()) }()

	result := map[string]any{
		"capturedAt": now.UTC().Format(time.RFC3339),
		// Snapshot of the runtime gauges at capture time, so the profile can
		// be correlated with the heartbeat trend without a second command.
		// Must go through h.collectAgentRuntime — the raw
		// collectors.CollectRuntimeStats() never populates the worker-pool
		// wedge gauges (commandsInFlight/commandsOverdue), which are exactly
		// what an operator chasing an overdue-commands trend needs (#2422).
		"runtime": h.collectAgentRuntime(now),
	}

	if wantHeap {
		// Force a GC first so the heap profile reflects live (in-use) objects
		// rather than garbage awaiting collection — same effect as
		// net/http/pprof's ?gc=1.
		runtime.GC()
		b64, size, err := capturePprofProfile("heap")
		if err != nil {
			return tools.CommandResult{Status: "failed", Error: err.Error()}
		}
		result["heapProfileBase64"] = b64
		result["heapProfileBytes"] = size
	}

	if wantGoroutine {
		b64, size, err := capturePprofProfile("goroutine")
		if err != nil {
			return tools.CommandResult{Status: "failed", Error: err.Error()}
		}
		result["goroutineProfileBase64"] = b64
		result["goroutineProfileBytes"] = size
	}

	if wantLeak {
		// The leak detector runs a GC cycle to find unreachable blocked
		// goroutines.
		b64, size, err := capturePprofProfile("goroutineleak")
		if err != nil {
			return tools.CommandResult{Status: "failed", Error: err.Error()}
		}
		result["goroutineleakProfileBase64"] = b64
		result["goroutineleakProfileBytes"] = size
	}

	if wantCPU {
		b64, size, err := captureCPUProfile(time.Duration(capturePprofCPUDurationNs.Load()), h.pool.Stopping())
		if err != nil {
			return tools.CommandResult{Status: "failed", Error: err.Error()}
		}
		result["cpuProfileBase64"] = b64
		result["cpuProfileBytes"] = size
	}

	return tools.NewSuccessResult(result, 0)
}

// capturePprofProfile writes the named runtime/pprof profile (debug=0 →
// gzip-compressed protobuf, the format `go tool pprof` consumes) and returns
// it base64-encoded along with its raw byte size.
func capturePprofProfile(name string) (string, int, error) {
	p := pprof.Lookup(name)
	if p == nil {
		return "", 0, fmt.Errorf("profile %q not found", name)
	}
	var buf bytes.Buffer
	if err := p.WriteTo(&buf, 0); err != nil {
		return "", 0, fmt.Errorf("failed to write %s profile: %v", name, err)
	}
	if buf.Len() > maxProfileBytes {
		return "", 0, fmt.Errorf("%s profile is %d bytes, exceeds the %d byte result cap", name, buf.Len(), maxProfileBytes)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes()), buf.Len(), nil
}

// captureCPUProfile samples CPU for d and returns the profile base64-encoded
// with its raw size. Only one CPU profile can run per process, so a second
// concurrent start fails. Closing stop (agent shutdown) ends the capture
// early with an error. Never forces a GC.
func captureCPUProfile(d time.Duration, stop <-chan struct{}) (string, int, error) {
	var buf bytes.Buffer
	if err := pprof.StartCPUProfile(&buf); err != nil {
		return "", 0, fmt.Errorf("CPU profile already running: %w", err)
	}
	select {
	case <-time.After(d):
	case <-stop:
		pprof.StopCPUProfile()
		return "", 0, errors.New("cpu profile capture was cancelled by agent shutdown")
	}
	pprof.StopCPUProfile()
	if buf.Len() > maxProfileBytes {
		return "", 0, fmt.Errorf("cpu profile is %d bytes, exceeds the %d byte result cap", buf.Len(), maxProfileBytes)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes()), buf.Len(), nil
}
