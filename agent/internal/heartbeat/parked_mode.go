package heartbeat

import (
	"math/rand/v2"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/parked"
)

// Parked mode (#8318 wave D-1a).
//
// A device enrolled into its partner's holding area (a deploy key's
// destination) is confined by the server to a short allow-list until a
// person assigns it to a customer organization; every other agent route
// answers 403 device_pending_assignment and the WebSocket upgrade is refused.
// Without a parked mode the agent kept calling all of them on their usual
// cadences (~7 refused requests and ~14 WARN lines a minute per device), and
// the startup hardware and patch inventory, refused while parked, were not
// sent again for up to a day after assignment.
//
// While parked:
//   - the heartbeat, command delivery, token rotation, rebind and TPM
//     attestation run exactly as before;
//   - the tick schedules nothing else (inventory, security, sessions,
//     posture, event logs, reliability, boot performance, hardware health,
//     time sync, helper reconciles), and loopReady refuses every route the
//     server would refuse, so a sender already in flight makes no request;
//   - the log shipper holds its buffer, the UniFi and workspace loops and
//     the WebSocket wait for the state to change (internal/parked readers).
//
// On assignment (the first successful beat without `parked: true`) every
// loop resumes at once, the WebSocket redials, and the startup sends run
// again once: inventory, hardware, patches, and reliability when due; at most
// once per parkedResumeMinInterval.
//
// The state lives in internal/parked; this file owns its transitions' side
// effects and the one INFO line on each.

// parkedSelfRenewInterval bounds how often a parked agent starts a
// self-initiated certificate renewal for a certificate that is merely close
// to expiry. A server that bounds parked certificates refuses parked renewal
// (403 device_pending_assignment) and issues the real certificate at
// assignment, so retrying every tick only produced a refused request and an
// error line a minute. An expired certificate is still recovered every tick.
const parkedSelfRenewInterval = time.Hour

// parkedResumeMinInterval is the least time between two full resumes
// (resumeAfterParked). Each one runs the inventory, hardware and patch scans;
// once a beat in this process has said `parked: true`, every later refusal
// re-parks and the next full beat would resume again, with nothing to bound
// how often. Today only a server that really sees the device as parked sends
// the refusal, so this is a bound, not a fix. A resume skipped inside the
// window loses nothing: the previous one stamped the cadence gates, so the
// regular inventory, hardware and patch cadences carry on from it.
const parkedResumeMinInterval = time.Hour

// parkedAllowedRoutes mirrors the server's allow-list
// (apps/api/src/middleware/agentAuthParked.ts) plus the routes that
// authenticate outside agent auth (renew-cert*, rebind-confirm). Matched on
// the path after /api/v1/agents/<agentId>/; "*" matches one id segment.
var parkedAllowedRoutes = [][]string{
	{"heartbeat"},
	{"commands"},
	{"commands", "*", "result"},
	{"rotate-token"},
	{"rotate-token", "confirm"},
	{"uninstall-intent"},
	{"rebind"},
	{"rebind-confirm"},
	{"attestation", "challenge"},
	{"attestation", "complete"},
	{"renew-cert"},
	{"renew-cert", "challenge"},
	{"renew-cert", "confirm"},
}

// parkedAllowsURL reports whether a parked device may call rawURL: true for
// the allow-listed agent routes, false for every other agent route and for
// anything that is not an agent route at all (the server refuses extension
// and workspace routes for a parked device too).
func parkedAllowsURL(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	segs := strings.Split(strings.Trim(u.Path, "/"), "/")
	// api / v1 / agents / <id> / <route...>
	if len(segs) < 5 || segs[0] != "api" || segs[1] != "v1" || segs[2] != "agents" {
		return false
	}
	route := segs[4:]
	for _, allowed := range parkedAllowedRoutes {
		if len(allowed) != len(route) {
			continue
		}
		match := true
		for i, seg := range allowed {
			if seg != "*" && seg != route[i] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

// SetParkedState shares st with this heartbeat, which owns its transitions:
// the heartbeat reports what each beat says, and logs and resumes on every
// change. Call it before Start, with the State the other loops read.
func (h *Heartbeat) SetParkedState(st *parked.State) {
	if st == nil {
		return
	}
	st.SetObserver(h.onParkedTransition)
	h.parkedState = st
}

// ParkedState is the State this heartbeat reports into.
func (h *Heartbeat) ParkedState() *parked.State { return h.parkedState }

// isParked reports whether the device is parked now. A heartbeat built
// without a State (most tests) is never parked.
func (h *Heartbeat) isParked() bool { return h.parkedState.Parked() }

// parkedRefuses reports whether the server would refuse method+rawURL because
// the device is parked. Logs nothing: entering the state logged once.
func (h *Heartbeat) parkedRefuses(rawURL string) bool {
	return h.isParked() && !parkedAllowsURL(rawURL)
}

// observeParkedBeat reports a successful heartbeat response to the state. It
// is called at the start of processHeartbeatResponse for a parked beat, so
// nothing the response triggers calls a refused route, and at the end for a
// full beat, so the resumed sends see the configuration it carried.
func (h *Heartbeat) observeParkedBeat(isParked bool) {
	h.parkedState.ObserveBeat(isParked)
}

// noteParkedRefusal checks a non-2xx response for the parked refusal and, if
// it is one, records it. It reports whether it was, so the caller can skip
// its warning: the refusal is expected while parked.
func (h *Heartbeat) noteParkedRefusal(resp *http.Response) bool {
	if !parked.IsRefusal(resp) {
		return false
	}
	h.parkedState.NoteRefusal()
	return true
}

// onParkedTransition is the State's observer: one INFO line per change, and
// the resume on leaving. It runs synchronously on the goroutine that made the
// observation; a Left comes only from processHeartbeatResponse, before the
// tick loop schedules this tick's sends.
func (h *Heartbeat) onParkedTransition(ev parked.Event) {
	LogParkedTransition(ev)
	if ev.Transition == parked.Left {
		h.resumeAfterParked(time.Now())
		// A full beat leaves the state at its end, after the identity block
		// it carried was applied while still parked: fetch the logo that
		// beat announced now, not one beat later. Non-blocking.
		h.maybeFetchPromptLogo()
	}
}

// LogParkedTransition writes the one INFO line for a transition. It is the
// whole observer until the heartbeat exists (agentapp installs it when it
// creates the State, since the log shipper shares the State first), and part
// of onParkedTransition after.
func LogParkedTransition(ev parked.Event) {
	switch ev.Transition {
	case parked.Entered:
		log.Info("device is waiting in its partner's holding area for assignment; "+
			"suspending inventory, telemetry, log shipping, UniFi and workspace collection and the WebSocket until it is assigned "+
			"(heartbeat, commands, credential rotation, rebind and attestation continue)",
			"signal", string(ev.Source))
	case parked.Left:
		if ev.RefusalMuted {
			// The server refused a request as parked but its beat does not
			// say so: a server older than the signal. Resume as before.
			log.Info("server does not report the holding-area state on its heartbeat; resuming normal operation",
				"parkedFor", ev.ParkedFor.Round(time.Second))
		} else {
			log.Info("device assigned; resuming every loop and re-sending startup inventory",
				"parkedFor", ev.ParkedFor.Round(time.Second))
		}
	}
}

// resumeAfterParked re-runs the startup sends once, staggered like a
// startup, and stamps their cadence gates so the tick that follows does not
// send them a second time. Every other cadence (security, sessions, posture,
// event logs) is already due, because the tick scheduled nothing while
// parked, and fires on the next tick.
func (h *Heartbeat) resumeAfterParked(now time.Time) {
	if !h.claimParkedResume(now) {
		log.Debug("skipping the startup re-send after leaving the holding area: the last one ran less than parkedResumeMinInterval ago",
			"minInterval", parkedResumeMinInterval)
		return
	}
	postReliability := h.reliabilityCol != nil && reliabilityPostDue(h.loadLastReliabilityUpdate(), now)
	h.mu.Lock()
	prev := struct{ inventory, hardware, patch, patchRetry, reliability time.Time }{
		h.lastInventoryUpdate, h.lastHardwareUpdate, h.lastPatchUpdate, h.nextPatchRetryAt, h.lastReliabilityUpdate,
	}
	h.lastInventoryUpdate = now
	h.lastHardwareUpdate = now
	h.lastPatchUpdate = now
	h.nextPatchRetryAt = time.Time{}
	if postReliability {
		h.lastReliabilityUpdate = now
	}
	h.mu.Unlock()

	// Each gate is put back only if it still holds this resume's stamp, so a
	// later send's own stamp is never undone.
	restore := func(gate *time.Time, before time.Time) func() {
		return func() {
			h.mu.Lock()
			if gate.Equal(now) {
				*gate = before
			}
			h.mu.Unlock()
		}
	}
	r := &parkedResumeRun{claimedAt: now}
	tasks := []startupTask{
		h.parkedResumeTask(r, "inventory", h.sendInventory, restore(&h.lastInventoryUpdate, prev.inventory)),
		h.parkedResumeTask(r, "hardware inventory", h.sendHardwareInventory, restore(&h.lastHardwareUpdate, prev.hardware)),
		h.parkedResumeTask(r, "patch inventory", h.sendPatchInventory, func() {
			h.mu.Lock()
			if h.lastPatchUpdate.Equal(now) {
				h.lastPatchUpdate = prev.patch
				h.nextPatchRetryAt = prev.patchRetry
			}
			h.mu.Unlock()
		}),
	}
	if postReliability {
		tasks = append(tasks, h.parkedResumeTask(r, "reliability", func() { h.sendReliabilityMetrics(now) },
			restore(&h.lastReliabilityUpdate, prev.reliability)))
	}
	startParkedResume(h, tasks)
}

// parkedResumeRun is what the tasks of one resume share: the slot they
// claimed, and whether any of them already ran into a refusal.
type parkedResumeRun struct {
	claimedAt time.Time
	refused   atomic.Bool
}

// parkedResumeTask wraps one resume send. The sends run up to the startup
// stagger after the resume stamped their gates, each on its own goroutine.
//
//   - Parked before it runs: the send makes no request. Its stamp is put back
//     and, unless another send of this resume already ran into a refusal, the
//     hourly slot is released, so the next resume sends it: otherwise a device
//     parked and reassigned within the hour would wait for the 24-hour
//     hardware gate, the delay parked mode removes.
//   - Parked after it ran (its own request was refused, or another route's was
//     during the send): the scan already ran. Its stamp is put back, so the
//     regular cadence owns the next attempt, but the slot stays spent, and the
//     sends of this resume that run later no longer release it. A server whose
//     beat says "not parked" while its routes refuse would otherwise get a
//     full scan on every park/unpark cycle.
//
// A skipped send that released the slot before a sibling was refused needs no
// undo: the device only leaves the parked state through a new resume, which
// claims the slot again.
func (h *Heartbeat) parkedResumeTask(r *parkedResumeRun, name string, run func(), restore func()) startupTask {
	return startupTask{name: name, run: func() {
		if h.isParked() {
			restore()
			if !r.refused.Load() {
				h.parkedResumeAt.CompareAndSwap(r.claimedAt.UnixNano(), 0)
			}
			log.Debug("startup re-send skipped: the device was parked again; it will be sent after the next assignment", "send", name)
			return
		}
		run()
		if h.isParked() {
			restore()
			r.refused.Store(true)
			log.Debug("startup re-send refused: the device was parked again; the regular cadence will send it after assignment", "send", name)
		}
	}}
}

// claimParkedResume reports whether a full resume may run at now, and if so
// records it: at most one per parkedResumeMinInterval.
func (h *Heartbeat) claimParkedResume(now time.Time) bool {
	for {
		last := h.parkedResumeAt.Load()
		if last != 0 && now.Sub(time.Unix(0, last)) < parkedResumeMinInterval {
			return false
		}
		if h.parkedResumeAt.CompareAndSwap(last, now.UnixNano()) {
			return true
		}
	}
}

// startParkedResume runs the resume tasks; a seam so tests can capture them.
// The stagger matches startup (W09): a bulk assignment would otherwise send
// every assigned device's full inventory in the same second.
var startParkedResume = func(h *Heartbeat, tasks []startupTask) {
	h.staggerStartup(tasks, startupStaggerWindow, rand.Float64, time.After)
}

// waitHardwareHealthUntilAssigned blocks the first hardware-health run while
// the device is parked. It returns at once when the device is not parked, and
// false when the heartbeat shuts down while waiting. After a wait it adds the
// startup stagger, so a bulk assignment does not collect and submit on every
// device in the same second.
func (h *Heartbeat) waitHardwareHealthUntilAssigned(rnd func() float64, after func(time.Duration) <-chan time.Time) bool {
	waited := false
	for {
		changed := h.parkedState.Changed() // before isParked: a change in between is not missed
		if !h.isParked() {
			break
		}
		waited = true
		select {
		case <-h.hwContext.Done():
			return false
		case <-changed:
		}
	}
	if !waited {
		return true
	}
	select {
	case <-h.hwContext.Done():
		return false
	case <-after(time.Duration(rnd() * float64(startupStaggerWindow))):
		return true
	}
}

// parkedSelfRenewAllowed rate-limits a self-initiated renewal of a
// certificate that has not expired yet while the device is parked; see
// parkedSelfRenewInterval. Always true when not parked.
func (h *Heartbeat) parkedSelfRenewAllowed(now time.Time) bool {
	if !h.isParked() {
		return true
	}
	last := h.parkedSelfRenewAt.Load()
	if last != 0 && now.Sub(time.Unix(0, last)) < parkedSelfRenewInterval {
		return false
	}
	return h.parkedSelfRenewAt.CompareAndSwap(last, now.UnixNano())
}
