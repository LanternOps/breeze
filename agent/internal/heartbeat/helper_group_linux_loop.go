package heartbeat

import (
	"context"
	"errors"
	"time"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// When the Linux daemon reconciles the breeze group, and what it logs. No
// build tag, so the tests run on every runner; the reconcile itself is
// sessionbroker.ReconcileIPCGroupMembersOnHost on Linux (helper_group_linux.go).
//
// The loop reconciles once at start, again whenever the session collector
// reports a login or logout (the Linux session detector polls logind every
// 5 s), once more IPCGroupRemovalConfirmInterval later while a removal waits
// for its confirming answer or the session list could not be read, sooner
// than the recheck after a pass with warnings or an incomplete answer
// (retryAfterUncleanPass), and otherwise every
// linuxIPCGroupRecheckInterval. Triggers that arrive while a reconcile runs
// collapse into one more run. If logind is not there at start, the loop asks
// once more noLoginServiceRetryDelay later.
//
// An account the agent added stays in the group after its sessions end; only
// an account that no longer exists, or whose name now belongs to another uid,
// is removed (see sessionbroker.ReconcileLinuxIPCGroupMembers). While such a
// removal waits for its confirming answer, the loop follows up every
// IPCGroupRemovalConfirmInterval, so an answer that finds the account again
// is seen.
//
// Unlike macOS, the agent does not restart helpers after an addition: a Linux
// process's groups are fixed when its login starts, and a helper restarted
// through the user's systemd manager inherits the manager's groups, so an
// addition takes effect at the account's next login.

type linuxIPCGroupLoop struct {
	reconcile func() (sessionbroker.IPCGroupReconcileResult, error)
	notices   *ipcGroupNotices
	trigger   chan struct{}
	// noLoginServiceRetried is set once the one retry after a "no login
	// service" answer has been scheduled.
	noLoginServiceRetried bool
	// uncleanPasses counts the passes in a row with warnings or an
	// incomplete answer (see retryAfterUncleanPass).
	uncleanPasses int
	// noLoginServiceLogged counts the "no login service" notices logged; at
	// most one per process.
	noLoginServiceLogged int
	// unlistedServiceLogged counts the notices logged for sessions refused
	// only for their login service; one per account and service.
	unlistedServiceLogged int
	// serviceListLogged counts the notices logged for lines of the list
	// file that were not used; one per line, text and reason.
	serviceListLogged int
}

// linuxIPCGroupRecheckInterval is when the loop reconciles again after a pass
// that left nothing to follow up. A recorded account can be deleted, or its
// name taken by another uid, without any session event on this host (a
// directory account, or a login that is not graphical); the recheck bounds
// how long such an account keeps the group.
const linuxIPCGroupRecheckInterval = 15 * time.Minute

// noLoginServiceRetryDelay is when the loop asks logind once more after
// finding none: at boot the agent can start before systemd-logind has.
const noLoginServiceRetryDelay = 30 * time.Second

func newLinuxIPCGroupLoop(reconcile func() (sessionbroker.IPCGroupReconcileResult, error)) *linuxIPCGroupLoop {
	return &linuxIPCGroupLoop{reconcile: reconcile, notices: &ipcGroupNotices{}, trigger: make(chan struct{}, 1)}
}

// notify asks for a reconcile. It never blocks.
func (l *linuxIPCGroupLoop) notify(sessionbroker.SessionEvent) {
	select {
	case l.trigger <- struct{}{}:
	default:
	}
}

func (l *linuxIPCGroupLoop) run(ctx context.Context) {
	followUp := l.once()
	for {
		var timer <-chan time.Time
		var t *time.Timer
		if followUp > 0 {
			t = time.NewTimer(followUp)
			timer = t.C
		}
		select {
		case <-ctx.Done():
			if t != nil {
				t.Stop()
			}
			return
		case <-l.trigger:
		case <-timer:
		}
		if t != nil {
			t.Stop()
		}
		followUp = l.once()
	}
}

// once reconciles, logs the result and returns when to reconcile again
// without a session event (0: not needed).
func (l *linuxIPCGroupLoop) once() time.Duration {
	group := sessionbroker.IPCGroupName
	res, err := l.reconcile()
	if errors.Is(err, sessionbroker.ErrNoLoginService) {
		if !l.noLoginServiceRetried {
			l.noLoginServiceRetried = true
			return noLoginServiceRetryDelay
		}
		if l.noLoginServiceLogged == 0 {
			l.noLoginServiceLogged++
			log.Warn("no systemd-logind on this host; no account is added to the IPC group, so desktop helpers cannot reach the agent socket",
				"group", group, "error", err.Error())
		}
		return 0
	}
	if err != nil {
		log.Warn("could not read the graphical login sessions; IPC group membership left unchanged",
			"group", group, "error", err.Error())
		return sessionbroker.IPCGroupRemovalConfirmInterval
	}
	for _, name := range res.Added {
		log.Info("added a user with a graphical login session to the IPC group for desktop-helper socket access; it takes effect at the user's next login",
			"user", name, "group", group)
	}
	for _, name := range res.Removed {
		log.Info("removed a user whose account no longer exists from the IPC group",
			"user", name, "group", group)
	}
	for _, name := range res.AwaitingRemoval {
		log.Debug("a user the agent added no longer exists, or its name now belongs to another uid; it is removed if a later answer confirms it",
			"user", name, "group", group)
	}
	for _, name := range res.RemovalVetoed {
		log.Debug("a user the agent added has no graphical login session and stays in the IPC group while the account exists",
			"user", name, "group", group)
	}
	for _, o := range res.Refused {
		if l.notices.first("refused", o.UID) {
			log.Warn("a user with a graphical login session cannot join the IPC group, so their desktop helper is refused the agent socket; while they are signed in no account is removed from the group",
				"uid", o.UID, "reason", o.Reason, "group", group)
		}
	}
	for _, u := range res.UnlistedServices {
		if l.notices.first("unlisted-service:"+u.Service, u.UID) {
			l.unlistedServiceLogged++
			log.Warn(unlistedLoginServiceMessage(u.Service),
				"uid", u.UID, "service", u.Service, "group", group)
		}
	}
	for _, n := range res.ServiceListNotices {
		if l.notices.first("service-list:"+n.Text+"\x00"+n.Reason, n.Line) {
			l.serviceListLogged++
			log.Warn("a line of the graphical login service list was not used",
				"path", sessionbroker.LinuxGraphicalLoginServicesPath, "line", n.Line, "text", n.Text, "reason", n.Reason, "group", group)
		}
	}
	for _, w := range res.Warnings {
		log.Warn("IPC group membership", "group", group, "error", w.Error())
	}
	if len(res.AwaitingRemoval) > 0 {
		// The confirming answer is due one confirm interval on.
		return sessionbroker.IPCGroupRemovalConfirmInterval
	}
	if len(res.Warnings) > 0 || res.Incomplete {
		return l.retryAfterUncleanPass()
	}
	l.uncleanPasses = 0
	return linuxIPCGroupRecheckInterval
}

// retryAfterUncleanPass is the follow-up after a pass with warnings or an
// incomplete answer: the confirm interval, doubling with each further such
// pass up to linuxIPCGroupRecheckInterval, so a failure that persists is not
// retried and logged every few minutes for ever. A clean pass resets it.
func (l *linuxIPCGroupLoop) retryAfterUncleanPass() time.Duration {
	d := sessionbroker.IPCGroupRemovalConfirmInterval
	for range l.uncleanPasses {
		if d >= linuxIPCGroupRecheckInterval {
			break
		}
		d *= 2
	}
	l.uncleanPasses++
	return min(d, linuxIPCGroupRecheckInterval)
}

// unlistedLoginServiceMessage is the warning for a session refused only for
// its login service. It does not invite listing the service: a general login,
// remote-shell, user-switching or scheduled-job service opens sessions whose
// type their own user can set, so listing one would let every account that
// uses it join. For those names it says they cannot be listed at all.
func unlistedLoginServiceMessage(service string) string {
	if reason, refused := sessionbroker.RefusedGraphicalLoginService(service); refused {
		return "a user's session reports a graphical type but was opened by a login service that cannot be listed as a graphical login service (" + reason + "), so the user does not join the IPC group"
	}
	return "a user's graphical session was opened by a login service that is not a listed graphical login service, so the user does not join the IPC group; only a display manager or remote-desktop service that signs the user in itself belongs in " +
		sessionbroker.LinuxGraphicalLoginServicesPath + ": listing any other kind of login service would let every account that uses it join"
}
