package heartbeat

import (
	"math/rand/v2"
	"net/http"
	"net/url"
	"strings"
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
// again once: inventory, hardware, patches, and reliability when due; each at
// most once per parkedResumeMinInterval.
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

// parkedResumeMinInterval is the least time between two runs of the same
// resume send (resumeAfterParked). The sends run the inventory, hardware and
// patch scans; once a beat in this process has said `parked: true`, every
// later refusal re-parks and the next full beat resumes again, with nothing
// else to bound how often. The bound is per send and counted from when the
// send ran: a send skipped because the device was parked again costs nothing
// and is due at the next resume, and one that ran, refused or not, is not
// repeated by a resume within the interval whatever the other sends did.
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
		// it carried was applied while still parked: fetch the assets that
		// beat announced now, not one beat later. Non-blocking.
		h.maybeFetchPromptBranding()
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
//
// A send still pending from an earlier resume is left to that task (the
// stagger is longer than a beat, so tasks of one resume can outlive the next
// transition), and one that ran within parkedResumeMinInterval is left to its
// regular cadence.
func (h *Heartbeat) resumeAfterParked(now time.Time) {
	sends := []parkedResumeSend{
		{name: "inventory", run: h.sendInventory, gate: &h.lastInventoryUpdate},
		{name: "hardware inventory", run: h.sendHardwareInventory, gate: &h.lastHardwareUpdate},
		{name: "patch inventory", run: h.sendPatchInventory, gate: &h.lastPatchUpdate, retryAt: &h.nextPatchRetryAt},
	}
	if h.reliabilityCol != nil && reliabilityPostDue(h.loadLastReliabilityUpdate(), now) {
		sends = append(sends, parkedResumeSend{name: "reliability", run: func() { h.sendReliabilityMetrics(now) }, gate: &h.lastReliabilityUpdate})
	}

	var tasks []startupTask
	h.mu.Lock()
	for _, s := range sends {
		if h.parkedResumePending[s.name] || !parkedIntervalElapsed(now, h.parkedResumeRanAt[s.name], parkedResumeMinInterval) {
			continue
		}
		tasks = append(tasks, h.scheduleParkedResumeSendLocked(s, now))
	}
	h.mu.Unlock()
	if len(tasks) == 0 {
		log.Debug("no startup re-send after leaving the holding area: each is pending or ran less than parkedResumeMinInterval ago",
			"minInterval", parkedResumeMinInterval)
		return
	}
	startParkedResume(h, tasks)
}

// parkedResumeSend is one send of a resume and the cadence gate it stamps.
// retryAt is set for patches only: their armed retry, cleared with the stamp.
type parkedResumeSend struct {
	name    string
	run     func()
	gate    *time.Time
	retryAt *time.Time
}

// scheduleParkedResumeSendLocked marks s pending, stamps its gate and returns
// the task that runs it, up to the startup stagger later on its own goroutine.
//
//   - Parked when the task fires: nothing is scanned or requested. The stamp
//     is put back and the send is due at the next resume: otherwise a device
//     parked and reassigned within the hour would wait for the 24-hour
//     hardware gate, the delay parked mode removes.
//   - Parked while it ran (its own request was refused, or another route's
//     was): the stamp is put back, so the regular cadence owns the next
//     attempt, but the run counts for parkedResumeMinInterval. A server whose
//     beat says "not parked" while its routes refuse would otherwise get a
//     full scan on every park/unpark cycle.
//
// At most one task per send is pending, so the gate value saved here is never
// another resume's stamp. Caller must hold h.mu.
func (h *Heartbeat) scheduleParkedResumeSendLocked(s parkedResumeSend, now time.Time) startupTask {
	if h.parkedResumePending == nil {
		h.parkedResumePending = map[string]bool{}
		h.parkedResumeRanAt = map[string]time.Time{}
	}
	h.parkedResumePending[s.name] = true
	before := *s.gate
	*s.gate = now
	var retryBefore time.Time
	if s.retryAt != nil {
		retryBefore = *s.retryAt
		*s.retryAt = time.Time{}
	}
	// The gate is put back only if it still holds this resume's stamp, so a
	// later send's own stamp is never undone.
	restoreLocked := func() {
		if !s.gate.Equal(now) {
			return
		}
		*s.gate = before
		if s.retryAt != nil {
			*s.retryAt = retryBefore
		}
	}
	return startupTask{name: s.name, run: func() {
		changed := h.parkedState.Changed() // before isParked: a change in between is not missed
		h.mu.Lock()
		h.parkedResumePending[s.name] = false
		if h.isParked() {
			restoreLocked()
			h.mu.Unlock()
			log.Debug("startup re-send skipped: the device was parked again; it will be sent after the next assignment", "send", s.name)
			return
		}
		h.parkedResumeRanAt[s.name] = time.Now()
		h.mu.Unlock()

		s.run()

		// A device parked during the send may have been released again by
		// now, so compare with the state before it, not only the one after.
		select {
		case <-changed:
			h.mu.Lock()
			restoreLocked()
			h.mu.Unlock()
			log.Debug("startup re-send interrupted: the device was parked again; the regular cadence will send it after assignment", "send", s.name)
		default:
		}
	}}
}

// parkedIntervalElapsed reports whether interval has passed since last. A
// zero last is always elapsed, and so is one in the future: the clock was set
// back, and waiting for it to catch up could block for as long as it ran ahead.
func parkedIntervalElapsed(now, last time.Time, interval time.Duration) bool {
	if last.IsZero() {
		return true
	}
	elapsed := now.Sub(last)
	return elapsed < 0 || elapsed >= interval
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
	if last != 0 && !parkedIntervalElapsed(now, time.Unix(0, last), parkedSelfRenewInterval) {
		return false
	}
	return h.parkedSelfRenewAt.CompareAndSwap(last, now.UnixNano())
}
