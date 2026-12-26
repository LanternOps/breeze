//go:build darwin

package heartbeat

import (
	"context"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

const darwinDesktopHandoffDelay = 750 * time.Millisecond

func (h *Heartbeat) startDarwinDesktopWatcher() {
	if h.sessionBroker == nil {
		return
	}

	// Set initial console user so session selection is correct from startup.
	detector := sessionbroker.NewSessionDetector()
	sessions, err := detector.ListSessions()
	if err != nil {
		log.Warn("failed to detect initial console user, assuming login window",
			"error", err.Error())
	}
	var initialConsoleUser string
	if len(sessions) > 0 {
		initialConsoleUser = sessions[0].Username
	} else {
		initialConsoleUser = "loginwindow"
	}
	h.sessionBroker.SetConsoleUser(initialConsoleUser)
	locked := sessionbroker.ConsoleScreenLocked()
	h.sessionBroker.SetConsoleLocked(locked)

	// Broadcast the initial desktop state so any viewer that connects early
	// knows whether we are at the login window or in a user session.
	if locked {
		h.broadcastDarwinDesktopState("loginwindow")
	} else {
		h.broadcastDarwinDesktopState(initialConsoleUser)
	}

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		<-h.stopChan
		cancel()
	}()

	events := sessionbroker.WatchConsoleSessions(ctx, locked)
	go func() {
		for event := range events {
			switch event.Type {
			case sessionbroker.SessionLogin, sessionbroker.SessionLogout, sessionbroker.SessionSwitch:
				h.handleDarwinSessionEvent(event)
			case sessionbroker.SessionLock, sessionbroker.SessionUnlock:
				h.handleDarwinConsoleLockEvent(event)
			}
		}
	}()
}

func (h *Heartbeat) handleHelperSessionClosed(session *sessionbroker.Session) {
	if session == nil {
		return
	}
	// A helper session that ends takes its fence seed with it: the
	// successor must be seeded again rather than inheriting the claim.
	h.forgetHelperFenceSync(session.SessionID)
	if !session.HasScope("desktop") {
		return
	}
	h.reconcileDarwinDesktopOwners("helper_closed")
}

func (h *Heartbeat) handleDarwinSessionEvent(event sessionbroker.SessionEvent) {
	var newConsoleUser string

	// Update console user on the broker for session selection.
	switch event.Type {
	case sessionbroker.SessionLogout:
		// User logged out — console returns to login window.
		newConsoleUser = "loginwindow"
		h.sessionBroker.SetConsoleUser(newConsoleUser)
	case sessionbroker.SessionLogin:
		h.desktopLogout.end()
		newConsoleUser = event.Username
		h.sessionBroker.SetConsoleUser(newConsoleUser)
	case sessionbroker.SessionSwitch:
		if event.Username != "" {
			newConsoleUser = event.Username
			h.sessionBroker.SetConsoleUser(newConsoleUser)
		}
	}

	// Notify desktop helpers of console user change so they can switch
	// input injection method (CGEvent vs IOHIDPostEvent) and tell their
	// viewers the new desktop state.
	announce := func() {
		if newConsoleUser != "" {
			h.sessionBroker.BroadcastToDesktopSessions(ipc.TypeConsoleUserChanged,
				ipc.ConsoleUserChangedPayload{Username: newConsoleUser})
		}
	}
	// Brings up the helper for the new console user. It may restart a helper
	// that is running, so at a logout it waits until the old ones are closed.
	settle := func() {
		select {
		case <-time.After(darwinDesktopHandoffDelay):
		case <-h.stopChan:
			return
		}

		_ = h.spawnDesktopHelper("")
		h.reconcileDarwinDesktopOwners("session_" + string(event.Type))

		// Broadcast the new desktop state over any active WebRTC control
		// channels so the viewer can auto-handoff between WebRTC and VNC.
		h.broadcastDarwinDesktopState(newConsoleUser)
	}

	if event.Type == sessionbroker.SessionLogout {
		// Tear down stale user_session helpers so they don't linger, but only
		// after their viewers were told and could move to VNC (#15058).
		var leaving []leavingHelper
		for _, session := range h.sessionBroker.SessionsByDesktopContext(ipc.DesktopContextUserSession) {
			leaving = append(leaving, leavingHelper{id: session.SessionID, close: func() {
				if err := session.Close(); err != nil {
					log.Debug("failed to close helper after logout",
						"sessionId", session.SessionID, "error", err.Error())
				}
			}})
		}
		h.desktopLogout.begin(desktopLogout{
			helpers:  leaving,
			nextUser: event.NextUsername,
			announce: announce,
			inUse:    h.ownsAnyDesktop,
			closed:   settle,
			stop:     h.stopChan,
		})
		return
	}
	announce()
	go settle()
}

// handleDarwinConsoleLockEvent treats a locked screen as the login window for
// desktop routing (#10360): the lock screen drops synthetic input, so the
// viewer is handed to VNC Relay on lock and back to WebRTC on unlock. The
// user_session helper is kept, unlike a logout.
func (h *Heartbeat) handleDarwinConsoleLockEvent(event sessionbroker.SessionEvent) {
	locked := event.Type == sessionbroker.SessionLock
	h.sessionBroker.SetConsoleLocked(locked)
	if locked {
		h.broadcastDarwinDesktopState("loginwindow")
	} else {
		h.broadcastDarwinDesktopState(event.Username)
	}
}

func (h *Heartbeat) reconcileDarwinDesktopOwners(reason string) {
	if h.sessionBroker == nil {
		return
	}

	preferredID := ""
	if preferred := h.sessionBroker.PreferredDesktopSession(); preferred != nil {
		preferredID = preferred.SessionID
	}
	h.desktopOwners.Range(func(key, value any) bool {
		desktopSessionID, ok := key.(string)
		if !ok || desktopSessionID == "" {
			return true
		}

		owner := h.desktopOwnerSession(desktopSessionID)
		ownerID := ""
		if owner != nil {
			ownerID = owner.SessionID
		}
		switch reconcileDesktopOwnerStep(ownerID, preferredID, h.desktopLogout.isLeaving(ownerID)) {
		case desktopOwnerReport:
			h.forgetDesktopOwner(desktopSessionID)
			// Handoff disconnect, not a capture failure — no #5300 reason.
			go h.sendDesktopDisconnectNotification(desktopSessionID, "")
		case desktopOwnerDisconnect:
			h.disconnectDarwinDesktopOwner(desktopSessionID, owner, reason)
		}

		return true
	})
}

// broadcastDarwinDesktopState sends a desktop_state event to every active
// WebRTC session's control data channel. consoleUser is the current macOS
// console user as tracked by the session broker: "loginwindow" at the login
// screen, a real username when a user session is active.
func (h *Heartbeat) broadcastDarwinDesktopState(consoleUser string) {
	if h.desktopMgr == nil {
		return
	}
	state := "user_session"
	userName := consoleUser
	if consoleUser == "loginwindow" || consoleUser == "" {
		state = "loginwindow"
		userName = ""
	}
	h.desktopMgr.BroadcastDesktopState(state, userName)
}

func (h *Heartbeat) disconnectDarwinDesktopOwner(desktopSessionID string, owner *sessionbroker.Session, reason string) {
	if owner != nil {
		req := ipc.DesktopStopRequest{SessionID: desktopSessionID}
		_, err := owner.SendCommand("desk-handoff-"+desktopSessionID, ipc.TypeDesktopStop, req, 5*time.Second)
		if err != nil {
			log.Debug("desktop handoff stop failed",
				"sessionId", desktopSessionID,
				"helperSession", owner.SessionID,
				"reason", reason,
				"error", err.Error(),
			)
		}
	}

	h.forgetDesktopOwner(desktopSessionID)
	// Handoff disconnect, not a capture failure — no #5300 reason.
	go h.sendDesktopDisconnectNotification(desktopSessionID, "")
}
