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
// another user session, a reconnect and a second delivery of one command are starts
// with the same remote session id, so several holds can exist for a moment. Each has
// its own lease owner (opID), so that releasing one never touches another, even on
// one helper. Only its own start, or the end of the whole remote session, releases a
// hold that is not live yet.
type desktopLeaseHold struct {
	winID  uint32
	roles  []ipc.HelperRole
	opID   string
	live   bool               // the start was answered: a viewer streams under this hold
	helper string             // helper session that streams; "" while not live and in direct mode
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
// session's user helper. Returns the hold of this start, or a ready-to-return
// failure CommandResult.
func (h *Heartbeat) acquireDesktopLeases(sessionID string, winID uint32, wantConsentUI bool) (*desktopLeaseHold, *tools.CommandResult) {
	h.mu.Lock()
	lc := h.helperLifecycle
	h.desktopLeaseSeq++
	opID := desktopLeaseOpID(sessionID, h.desktopLeaseSeq)
	h.mu.Unlock()
	if lc == nil {
		r := tools.NewErrorResult(errors.New("helper lifecycle manager is not running"), 0)
		return nil, &r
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
			return nil, &r
		}
	}
	hold := &desktopLeaseHold{winID: winID, roles: roles, opID: opID}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.desktopLeases == nil {
		h.desktopLeases = make(map[string][]*desktopLeaseHold)
	}
	h.desktopLeases[sessionID] = append(h.desktopLeases[sessionID], hold)
	return hold, nil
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
	dropped := h.dropDesktopLeasesLocked(sessionID, func(*desktopLeaseHold) bool { return true })
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
}

// releaseUnansweredDesktopLeases releases the hold of a start that has ended without
// going live: it failed, was refused, or joined the other delivery of its command.
func (h *Heartbeat) releaseUnansweredDesktopLeases(sessionID string, own *desktopLeaseHold) {
	h.mu.Lock()
	dropped := h.dropDesktopLeasesLocked(sessionID, func(hold *desktopLeaseHold) bool { return hold == own && !hold.live })
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
}

// releaseFailedDesktopLeases releases the hold of a start that failed (nil when it
// took none). An earlier start keeps its hold only while its helper is connected and
// still owns the remote session; a helper that crashed reports nothing, so its hold
// goes too. viewed is the Windows session that is still viewed, or "" when none is;
// pending is true when another start is on its way.
func (h *Heartbeat) releaseFailedDesktopLeases(sessionID string, own *desktopLeaseHold) (viewed string, pending bool) {
	streaming := ""
	if owner := h.desktopOwnerSession(sessionID); owner != nil {
		streaming = owner.SessionID
	}
	h.mu.Lock()
	dropped := h.dropDesktopLeasesLocked(sessionID, func(hold *desktopLeaseHold) bool {
		return hold == own || (hold.live && hold.helper != streaming)
	})
	for _, hold := range h.desktopLeases[sessionID] {
		if hold.live {
			viewed = hold.target()
		} else {
			pending = true
		}
	}
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
	return viewed, pending
}

// releaseTornDownDesktop releases the target and leases of a start that was answered
// but must not stand. Another start of the remote session keeps its own, unless the
// remote session itself has ended.
func (h *Heartbeat) releaseTornDownDesktop(sessionID string, own *desktopLeaseHold) {
	if own == nil || h.desktopStartFence.isTerminal(sessionID) {
		h.releaseDesktopLeases(sessionID)
		h.takeDesktopTarget(sessionID)
		return
	}
	h.mu.Lock()
	dropped := h.dropDesktopLeasesLocked(sessionID, func(hold *desktopLeaseHold) bool { return hold == own })
	if len(h.desktopLeases[sessionID]) == 0 {
		delete(h.desktopTargets, sessionID)
	}
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
}

// endDesktopLeasesOf ends what the helper held for the remote session, after it
// reported that its viewer is gone. A start that is on its way keeps its hold and
// its target; if it is the one whose viewer left, desktopLeasesLive finds that out.
// It returns the Windows session that was viewed, for the end-of-session notice.
func (h *Heartbeat) endDesktopLeasesOf(sessionID string, helper *sessionbroker.Session) (viewed string) {
	h.mu.Lock()
	if len(h.desktopLeases[sessionID]) > 0 {
		viewed = helper.WinSessionID
	}
	dropped := h.dropDesktopLeasesLocked(sessionID, func(hold *desktopLeaseHold) bool {
		if !hold.live || hold.helper != helper.SessionID {
			return false
		}
		viewed = hold.target()
		return true
	})
	if viewed == "" {
		viewed = h.desktopTargets[sessionID]
	}
	if len(h.desktopLeases[sessionID]) == 0 {
		delete(h.desktopTargets, sessionID)
	}
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
	return viewed
}

func (hold *desktopLeaseHold) target() string { return strconv.FormatUint(uint64(hold.winID), 10) }

// dropDesktopLeasesLocked removes the holds that match and stops their renewal.
// The caller holds h.mu and passes the result to releaseDesktopHolds after
// unlocking.
func (h *Heartbeat) dropDesktopLeasesLocked(sessionID string, match func(*desktopLeaseHold) bool) []*desktopLeaseHold {
	var kept, dropped []*desktopLeaseHold
	for _, hold := range h.desktopLeases[sessionID] {
		if !match(hold) {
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

// desktopLeasesLive records that the start of this hold was answered, by the helper
// or in direct mode (""): the hold is renewed from now on, and the hold of the stream
// it replaces is released. Starts that are still on their way keep theirs.
func (h *Heartbeat) desktopLeasesLive(sessionID string, own *desktopLeaseHold, helperSessionID string) {
	h.mu.Lock()
	if own == nil || !slices.Contains(h.desktopLeases[sessionID], own) {
		// The whole remote session has ended meanwhile.
		h.mu.Unlock()
		return
	}
	// The viewer can be gone already: its report has removed the owner.
	owner, _ := h.desktopOwners.Load(sessionID)
	gone := helperSessionID != "" && owner != helperSessionID
	own.live, own.helper = true, helperSessionID
	dropped := h.dropDesktopLeasesLocked(sessionID, func(hold *desktopLeaseHold) bool {
		return hold.live && (gone || hold != own)
	})
	if len(h.desktopLeases[sessionID]) == 0 {
		delete(h.desktopTargets, sessionID)
	}
	h.mu.Unlock()
	h.releaseDesktopHolds(dropped)
	if !gone {
		h.renewDesktopLeases(sessionID, own)
	}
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

// renewDesktopLeases keeps the leases of a hold alive for the stream's
// lifetime. It stops itself when the system-role helper session has vanished
// on two consecutive ticks (stream died without a stop_desktop); the lease TTL
// + linger then reap the helper. Self-stopping deliberately does NOT release
// the leases — only an explicit stop/failure does, so a momentary broker blip
// can't tear down a live connect.
func (h *Heartbeat) renewDesktopLeases(sessionID string, hold *desktopLeaseHold) {
	h.mu.Lock()
	lc := h.helperLifecycle
	if lc == nil || !slices.Contains(h.desktopLeases[sessionID], hold) {
		h.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	hold.cancel = cancel
	winID, roles, opID, helper := hold.winID, hold.roles, hold.opID, hold.helper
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
				// A helper that took the place of a crashed one does not stream.
				if !h.helperSessionPresent(sysKey) || (helper != "" && h.sessionBroker.SessionByID(helper) == nil) {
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
