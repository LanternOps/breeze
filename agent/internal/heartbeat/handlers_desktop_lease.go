package heartbeat

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

const (
	desktopLeaseTTL = 5 * time.Minute
	// helperReadyBudget is the lifecycle startup timeout (90s) plus margin —
	// long enough for a cold spawn into an RDS session, short enough that the
	// API's command round-trip does not time out first.
	helperReadyBudget = 95 * time.Second
	// consentHelperWait bounds the head start given to the target session's
	// user helper before the consent prompt is sent. Missing it is not fatal:
	// the prompt then reports helper-absent and consentUnavailableBehavior
	// decides. Mirrored as AGENT_CONSENT_HELPER_WAIT_MS in
	// apps/api/src/routes/remote/consentTiming.ts, which sizes the viewer's
	// answer wait from it (#6818); change both together.
	consentHelperWait = 30 * time.Second
)

// desktopLeaseRenewEvery paces the renewal ticker. A var, not a const, so
// tests can shrink it; production never writes it after init.
var desktopLeaseRenewEvery = time.Minute

// desktopLeaseHold is what one start of a remote session holds. A switch to
// another user session and a reconnect are new starts with the same remote session
// id, so two holds can exist for a moment: the one of the helper that still
// streams and the one of the start that replaces it. Each has its own lease owner
// (opID), so that releasing one never touches the other, even on one helper.
type desktopLeaseHold struct {
	winID  uint32
	roles  []ipc.HelperRole
	opID   string
	helper string             // helper session that streams under this hold; "" until its start is answered
	cancel context.CancelFunc // stops the renewal goroutine; nil until renewal starts
}

func desktopLeaseOpID(sessionID string, seq uint64) string {
	return fmt.Sprintf("desk-%s-%d", sessionID, seq)
}

// lifecycleController returns the helper lifecycle manager, or nil when none
// runs. Read under h.mu because it is installed after construction.
func (h *Heartbeat) lifecycleController() helperLifecycleController {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.helperLifecycle
}

// helperWaitFailureMessage maps a typed wait result to the operator-facing
// error. Never a bare timeout string without a reason.
func helperWaitFailureMessage(res sessionbroker.HelperWaitResult) string {
	switch res.Status {
	case sessionbroker.HelperWaitFatalCooldown:
		return fmt.Sprintf("helper is in crash cooldown; retry in %s", res.RetryAfter.Round(time.Second))
	case sessionbroker.HelperWaitRetriesExhausted:
		return "helper failed to start after repeated attempts"
	case sessionbroker.HelperWaitSessionGone:
		return "target session has ended"
	case sessionbroker.HelperWaitSpawnerUnavailable:
		return "helper spawning is unavailable on this host"
	case sessionbroker.HelperWaitTimeout:
		return "helper did not become ready in time"
	}
	return "helper unavailable"
}

// acquireDesktopLeases takes the on-demand leases for a desktop connect:
// always the system role (capture); additionally the user role when a
// prompt/banner is configured, since consent UI renders through the target
// session's user helper. Returns nil on success or a ready-to-return failure
// CommandResult.
func (h *Heartbeat) acquireDesktopLeases(sessionID string, winID uint32, wantConsentUI bool) *tools.CommandResult {
	h.mu.Lock()
	lc := h.helperLifecycle
	h.desktopLeaseSeq++
	opID := desktopLeaseOpID(sessionID, h.desktopLeaseSeq)
	h.mu.Unlock()
	if lc == nil {
		r := tools.NewErrorResult(errors.New("helper lifecycle manager is not running"), 0)
		return &r
	}

	roles := []ipc.HelperRole{ipc.HelperRoleSystem}
	if wantConsentUI {
		roles = append(roles, ipc.HelperRoleUser)
	}
	for i, role := range roles {
		if err := lc.AcquireLease(winID, role, opID, desktopLeaseTTL); err != nil {
			// Roll back any lease taken before the failure so a half-acquired
			// connect can't keep a helper alive for a session that never streams.
			for _, taken := range roles[:i] {
				lc.ReleaseLease(winID, taken, opID)
			}
			msg := fmt.Sprintf("failed to reserve helper for session %d: %v", winID, err)
			if errors.Is(err, sessionbroker.ErrLeaseSessionNotFound) {
				msg = fmt.Sprintf("target session %d no longer exists", winID)
			}
			log.Warn("desktop lease acquisition failed",
				"sessionId", sessionID, "winSession", winID, "role", string(role), "error", err.Error())
			r := tools.NewErrorResult(errors.New(msg), 0)
			return &r
		}
	}
	h.mu.Lock()
	if h.desktopLeases == nil {
		h.desktopLeases = make(map[string][]*desktopLeaseHold)
	}
	h.desktopLeases[sessionID] = append(h.desktopLeases[sessionID], &desktopLeaseHold{winID: winID, roles: roles, opID: opID})
	h.mu.Unlock()
	return nil
}

// consentHelperPossible reports whether the target Windows session can host
// the user-role helper that renders consent prompts, notices and the session
// banner. False only when the lifecycle manager positively says it cannot
// (no signed-in user, or the session is not active). A failed check returns
// true so the caller keeps the bounded consentHelperWait rather than guessing
// the session is empty.
func (h *Heartbeat) consentHelperPossible(sessionID string, winID uint32) bool {
	lc := h.lifecycleController()
	if lc == nil {
		// acquireDesktopLeases reports the missing manager as the failure.
		return true
	}
	available, err := lc.HelperRoleAvailable(sessionbroker.HelperKey{WindowsSessionID: winID, Role: ipc.HelperRoleUser})
	if err != nil {
		log.Warn("could not check whether the target session has a signed-in user; waiting for the consent helper",
			"sessionId", sessionID, "winSession", winID, "error", err.Error())
		return true
	}
	if !available {
		log.Info("target session cannot host the consent helper (nobody signed in, or the session is disconnected); skipping the consent-helper wait",
			"sessionId", sessionID, "winSession", winID)
	}
	return available
}

// releaseDesktopLeases stops renewal and releases everything held for the
// remote session. Safe to call when nothing is held.
func (h *Heartbeat) releaseDesktopLeases(sessionID string) {
	h.mu.Lock()
	dropped := h.dropDesktopLeasesLocked(sessionID, func(int, *desktopLeaseHold) bool { return true })
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
}

// releasePendingDesktopLeases releases the holds of starts that were not answered.
// When an earlier start still streams it keeps its hold, and ok is true with the
// Windows session it shows.
func (h *Heartbeat) releasePendingDesktopLeases(sessionID string) (viewed string, ok bool) {
	h.mu.Lock()
	dropped := h.dropDesktopLeasesLocked(sessionID, func(_ int, hold *desktopLeaseHold) bool { return hold.helper == "" })
	if holds := h.desktopLeases[sessionID]; len(holds) > 0 {
		viewed, ok = holds[len(holds)-1].target(), true
	}
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
	return viewed, ok
}

// endDesktopLeasesOf ends what the helper held for the remote session, after it
// reported that its viewer is gone. A start that began later keeps its leases and
// its target. It returns the Windows session that was viewed, for the end-of-session
// notice. ok is false when no hold is recorded for this helper: then the caller ends
// the whole remote session.
func (h *Heartbeat) endDesktopLeasesOf(sessionID, helperSessionID string) (viewed string, ok bool) {
	h.mu.Lock()
	holds := h.desktopLeases[sessionID]
	last := -1
	for i, hold := range holds {
		if hold.helper == helperSessionID && helperSessionID != "" {
			last, viewed = i, hold.target()
		}
	}
	if last < 0 {
		h.mu.Unlock()
		return "", false
	}
	if last == len(holds)-1 {
		delete(h.desktopTargets, sessionID)
	}
	dropped := h.dropDesktopLeasesLocked(sessionID, func(i int, _ *desktopLeaseHold) bool { return i <= last })
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
	return viewed, true
}

func (hold *desktopLeaseHold) target() string { return strconv.FormatUint(uint64(hold.winID), 10) }

// dropDesktopLeasesLocked removes the holds that match and stops their renewal.
// The caller holds h.mu and passes the result to releaseDesktopHolds after
// unlocking.
func (h *Heartbeat) dropDesktopLeasesLocked(sessionID string, match func(int, *desktopLeaseHold) bool) []*desktopLeaseHold {
	var kept, dropped []*desktopLeaseHold
	for i, hold := range h.desktopLeases[sessionID] {
		if !match(i, hold) {
			kept = append(kept, hold)
			continue
		}
		if hold.cancel != nil {
			hold.cancel()
		}
		dropped = append(dropped, hold)
	}
	if len(kept) == 0 {
		delete(h.desktopLeases, sessionID)
	} else {
		h.desktopLeases[sessionID] = kept
	}
	return dropped
}

func (h *Heartbeat) releaseDesktopHolds(holds []*desktopLeaseHold) {
	lc := h.lifecycleController()
	if lc == nil {
		return
	}
	for _, hold := range holds {
		for _, role := range hold.roles {
			lc.ReleaseLease(hold.winID, role, hold.opID)
		}
	}
}

// desktopLeasesLive records that the start on Windows session winID was answered
// by the helper: its hold is renewed from now on, and the holds of earlier starts
// are released, because the viewer has left them.
func (h *Heartbeat) desktopLeasesLive(sessionID string, winID uint32, helperSessionID string) {
	h.mu.Lock()
	mine := -1
	for i, hold := range h.desktopLeases[sessionID] {
		if hold.winID == winID && (hold.helper == "" || hold.helper == helperSessionID) {
			mine = i
		}
	}
	// The viewer can be gone already: its report has removed the owner.
	owner, _ := h.desktopOwners.Load(sessionID)
	gone := owner != helperSessionID
	dropped := h.dropDesktopLeasesLocked(sessionID, func(i int, _ *desktopLeaseHold) bool { return i < mine || (gone && i == mine) })
	if gone || mine < 0 {
		h.mu.Unlock()
		h.releaseDesktopHolds(dropped)
		if !gone && h.acquireDesktopLeases(sessionID, winID, false) == nil {
			// The report about an earlier viewer took the hold of this start with
			// it (two starts on one helper that overlap). The session streams, so
			// it needs one. A stop that ran meanwhile tears the session down after
			// this, with everything it holds.
			log.Warn("a started desktop session had no helper lease; took it again", "sessionId", sessionID, "winSession", winID)
			h.desktopLeasesLive(sessionID, winID, helperSessionID)
		}
		return
	}
	hold := h.desktopLeases[sessionID][0]
	hold.helper = helperSessionID
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
	h.renewDesktopLeases(sessionID, hold)
}

// helperSessionPresent reports whether a helper for key is connected to the
// broker. The desktopHelperPresent seam overrides it in tests.
func (h *Heartbeat) helperSessionPresent(key sessionbroker.HelperKey) bool {
	h.mu.Lock()
	fn := h.desktopHelperPresent
	broker := h.sessionBroker
	h.mu.Unlock()
	if fn != nil {
		return fn(key)
	}
	if broker == nil {
		// No broker to ask — never claim the helper vanished, or renewal would
		// stop itself on a live stream.
		return true
	}
	return broker.HelperSessionByKey(key) != nil
}

// startDesktopLeaseRenewal keeps the desktop leases alive for the stream's
// lifetime. It stops itself when the system-role helper session has vanished
// on two consecutive ticks (stream died without a stop_desktop); the lease TTL
// + linger then reap the helper. Self-stopping deliberately does NOT release
// the leases — only an explicit stop/failure does, so a momentary broker blip
// can't tear down a live connect.
func (h *Heartbeat) startDesktopLeaseRenewal(sessionID string) {
	h.mu.Lock()
	holds := h.desktopLeases[sessionID]
	h.mu.Unlock()
	if len(holds) > 0 {
		h.renewDesktopLeases(sessionID, holds[len(holds)-1])
	}
}

func (h *Heartbeat) renewDesktopLeases(sessionID string, hold *desktopLeaseHold) {
	h.mu.Lock()
	lc := h.helperLifecycle
	if lc == nil || !slices.Contains(h.desktopLeases[sessionID], hold) {
		h.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	if hold.cancel != nil {
		// A start that joined another one is recorded twice.
		hold.cancel()
	}
	hold.cancel = cancel
	winID, roles, opID := hold.winID, hold.roles, hold.opID
	h.mu.Unlock()

	every := desktopLeaseRenewEvery
	go func() {
		ticker := time.NewTicker(every)
		defer ticker.Stop()
		gone := 0
		sysKey := sessionbroker.HelperKey{WindowsSessionID: winID, Role: ipc.HelperRoleSystem}
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				// A cancelled ctx and a fired ticker are both ready cases, and
				// select picks between ready cases at random — so without this
				// check the goroutine can run further renewal rounds after
				// releaseDesktopLeases() has already cancelled it and released
				// the roles, re-extending a TTL that was just released and
				// leaving the helper to linger instead of being reaped.
				if ctx.Err() != nil {
					return
				}
				if !h.helperSessionPresent(sysKey) {
					gone++
					if gone >= 2 {
						log.Warn("stopping desktop lease renewal: helper session vanished",
							"sessionId", sessionID, "winSession", winID)
						return
					}
					continue
				}
				gone = 0
				for _, role := range roles {
					if err := lc.RenewLease(winID, role, opID, desktopLeaseTTL); err != nil {
						log.Warn("desktop lease renewal failed, stopping renewal",
							"sessionId", sessionID, "winSession", winID, "role", string(role), "error", err.Error())
						return
					}
				}
			}
		}
	}()
}

// resolveDesktopTargetWinID parses the target session string ("" already
// defaulted to console by the caller) into the lease key form.
//
// Session 0 is rejected explicitly. It parses fine and a lease on it can even
// be acquired, but leaseRoleEligible refuses to spawn a helper for session 0
// (Session 0 isolation — it is the services session, never interactive), and
// WaitForHelperReady cannot report session-gone while the lease exists. The
// connect would therefore burn the full 95s helper budget and end with the
// misleading "helper did not become ready in time" instead of a typed reason.
// Broker.ConsoleSessionID() normalizes 0 to "" for the same reason; a stale
// picker, an older API, or a hand-built command can still put it in the
// payload.
func resolveDesktopTargetWinID(targetSession string) (uint32, error) {
	winID, err := sessionbroker.ParseWindowsSessionIDForHeartbeat(targetSession)
	if err != nil {
		return 0, fmt.Errorf("invalid targetSessionId %q: %w", targetSession, err)
	}
	if winID == 0 {
		return 0, errors.New("invalid targetSessionId 0: session 0 is never an interactive session")
	}
	return winID, nil
}
