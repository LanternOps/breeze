package heartbeat

import (
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

func TestLinuxIPCGroupLoopOnce(t *testing.T) {
	t.Run("a pending removal schedules a confirming reconcile", func(t *testing.T) {
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			return sessionbroker.IPCGroupReconcileResult{AwaitingRemoval: []string{"bob"}}, nil
		}}
		if got := l.once(); got != sessionbroker.IPCGroupRemovalConfirmInterval {
			t.Fatalf("follow-up = %v, want %v", got, sessionbroker.IPCGroupRemovalConfirmInterval)
		}
	})

	// A recorded account can be deleted, or its name taken by another uid,
	// with no session event on this host (a directory account, or a login
	// that is not graphical). A clean pass therefore still schedules a
	// recheck, so such an account does not keep the group until the next
	// graphical login.
	t.Run("a clean pass schedules a periodic recheck", func(t *testing.T) {
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			return sessionbroker.IPCGroupReconcileResult{Added: []string{"alice"}, AddedUIDs: []int{1000}}, nil
		}}
		if got := l.once(); got != linuxIPCGroupRecheckInterval {
			t.Fatalf("follow-up = %v, want %v", got, linuxIPCGroupRecheckInterval)
		}
		if linuxIPCGroupRecheckInterval <= 0 || linuxIPCGroupRecheckInterval > time.Hour {
			t.Fatalf("recheck interval %v is not a bounded period", linuxIPCGroupRecheckInterval)
		}
	})

	t.Run("no login service is retried once, then logged once and not retried", func(t *testing.T) {
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			return sessionbroker.IPCGroupReconcileResult{}, fmt.Errorf("loginctl: %w", sessionbroker.ErrNoLoginService)
		}}
		// At boot the agent can start before logind has: one bounded retry
		// before concluding there is none.
		if got := l.once(); got != noLoginServiceRetryDelay {
			t.Fatalf("first follow-up = %v, want %v", got, noLoginServiceRetryDelay)
		}
		if l.noLoginServiceLogged != 0 {
			t.Fatal("logged that there is no login service before the retry")
		}
		for range 3 {
			if got := l.once(); got != 0 {
				t.Fatalf("follow-up = %v, want none", got)
			}
		}
		if l.noLoginServiceLogged != 1 {
			t.Fatalf("logged %d times, want once", l.noLoginServiceLogged)
		}
	})

	t.Run("a login service found on the retry is used", func(t *testing.T) {
		calls := 0
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			calls++
			if calls == 1 {
				return sessionbroker.IPCGroupReconcileResult{}, fmt.Errorf("loginctl: %w", sessionbroker.ErrNoLoginService)
			}
			return sessionbroker.IPCGroupReconcileResult{Added: []string{"alice"}, AddedUIDs: []int{1000}}, nil
		}}
		if got := l.once(); got != noLoginServiceRetryDelay {
			t.Fatalf("first follow-up = %v", got)
		}
		if got := l.once(); got != linuxIPCGroupRecheckInterval || l.noLoginServiceLogged != 0 {
			t.Fatalf("follow-up = %v, logged %d", got, l.noLoginServiceLogged)
		}
	})

	t.Run("a session refused for its login service is logged once per account and service", func(t *testing.T) {
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			return sessionbroker.IPCGroupReconcileResult{UnlistedServices: []sessionbroker.UnlistedLoginService{
				{UID: 1004, Service: "login"}, {UID: 1005, Service: "greetd"},
			}}, nil
		}}
		for range 3 {
			l.once()
		}
		if l.unlistedServiceLogged != 2 {
			t.Fatalf("logged %d notices, want one per account and service (2)", l.unlistedServiceLogged)
		}
	})

	// A failed group edit, an unreadable record, or an answer that left a
	// session unread (it may have been a new graphical login) is retried
	// after the confirm interval rather than waiting for the next session
	// event or the periodic recheck.
	t.Run("warnings or an incomplete answer retry after the confirm interval", func(t *testing.T) {
		for name, res := range map[string]sessionbroker.IPCGroupReconcileResult{
			"warning":            {Warnings: []error{errors.New("gpasswd -a: exit status 3")}},
			"incomplete answer":  {Incomplete: true},
			"refused but listed": {Refused: []sessionbroker.RefusedSessionOwner{{UID: 1000, Reason: "x"}}, Incomplete: true},
		} {
			l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
				return res, nil
			}}
			if got := l.once(); got != sessionbroker.IPCGroupRemovalConfirmInterval {
				t.Fatalf("%s: follow-up = %v, want %v", name, got, sessionbroker.IPCGroupRemovalConfirmInterval)
			}
		}
	})

	// A failure that persists (an unreadable record, a group edit that keeps
	// failing) is not retried, and logged, every two minutes for ever: the
	// retry backs off to the periodic recheck, and a clean pass resets it.
	t.Run("a persistent warning backs off to the recheck interval", func(t *testing.T) {
		warn := true
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			if warn {
				return sessionbroker.IPCGroupReconcileResult{Warnings: []error{errors.New("record unreadable")}}, nil
			}
			return sessionbroker.IPCGroupReconcileResult{}, nil
		}}
		want := []time.Duration{2 * time.Minute, 4 * time.Minute, 8 * time.Minute, linuxIPCGroupRecheckInterval, linuxIPCGroupRecheckInterval}
		for i, w := range want {
			if got := l.once(); got != w {
				t.Fatalf("pass %d: follow-up = %v, want %v", i+1, got, w)
			}
		}
		warn = false
		if got := l.once(); got != linuxIPCGroupRecheckInterval {
			t.Fatalf("clean pass: follow-up = %v", got)
		}
		warn = true
		if got := l.once(); got != sessionbroker.IPCGroupRemovalConfirmInterval {
			t.Fatalf("first warning after a clean pass: follow-up = %v, want %v", got, sessionbroker.IPCGroupRemovalConfirmInterval)
		}
	})

	t.Run("a pending removal keeps the confirm interval while warnings back off", func(t *testing.T) {
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			return sessionbroker.IPCGroupReconcileResult{AwaitingRemoval: []string{"bob"}, Warnings: []error{errors.New("x")}}, nil
		}}
		for i := range 4 {
			if got := l.once(); got != sessionbroker.IPCGroupRemovalConfirmInterval {
				t.Fatalf("pass %d: follow-up = %v", i+1, got)
			}
		}
	})

	t.Run("a failed read retries after the confirm interval", func(t *testing.T) {
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			return sessionbroker.IPCGroupReconcileResult{}, errors.New("loginctl list-sessions: exit status 1")
		}}
		if got := l.once(); got != sessionbroker.IPCGroupRemovalConfirmInterval {
			t.Fatalf("follow-up = %v", got)
		}
	})
}

func TestLinuxIPCGroupLoopRunsAtStartAndOnEachTrigger(t *testing.T) {
	var runs atomic.Int32
	ran := make(chan struct{}, 8)
	release := make(chan struct{})
	l := newLinuxIPCGroupLoop(func() (sessionbroker.IPCGroupReconcileResult, error) {
		n := runs.Add(1)
		ran <- struct{}{}
		if n == 2 {
			<-release // hold the second run while triggers pile up
		}
		return sessionbroker.IPCGroupReconcileResult{}, nil
	})
	go l.run(t.Context())

	wait := func(n int) {
		t.Helper()
		select {
		case <-ran:
		case <-time.After(5 * time.Second):
			t.Fatalf("reconcile %d did not run", n)
		}
	}
	wait(1) // at start
	l.notify(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogin})
	wait(2)
	// Triggers while a run is in progress collapse into one more run, and
	// notify never blocks.
	for range 100 {
		l.notify(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogout})
	}
	close(release)
	wait(3)
	select {
	case <-ran:
		t.Fatalf("%d reconciles for 101 triggers; triggers must collapse", runs.Load())
	case <-time.After(200 * time.Millisecond):
	}
}

func TestLinuxIPCGroupLoopServiceListNotices(t *testing.T) {
	t.Run("each bad or refused line of the list file is logged once", func(t *testing.T) {
		l := &linuxIPCGroupLoop{notices: &ipcGroupNotices{}, reconcile: func() (sessionbroker.IPCGroupReconcileResult, error) {
			return sessionbroker.IPCGroupReconcileResult{ServiceListNotices: []sessionbroker.LoginServiceListNotice{
				{Line: 2, Text: "login", Reason: "a general login service"},
				{Line: 4, Text: "gdm password", Reason: "not a login service name"},
			}}, nil
		}}
		for range 3 {
			l.once()
		}
		if l.serviceListLogged != 2 {
			t.Fatalf("logged %d notices, want one per line (2)", l.serviceListLogged)
		}
	})
}

func TestUnlistedLoginServiceMessage(t *testing.T) {
	t.Run("an unlisted service names the risk instead of inviting the listing", func(t *testing.T) {
		msg := unlistedLoginServiceMessage("greetd")
		for _, want := range []string{sessionbroker.LinuxGraphicalLoginServicesPath, "display manager", "would let"} {
			if !strings.Contains(msg, want) {
				t.Errorf("message %q does not mention %q", msg, want)
			}
		}
		if strings.Contains(msg, "root can list it") {
			t.Errorf("message %q invites listing the service", msg)
		}
	})

	t.Run("a service that can never be listed says so", func(t *testing.T) {
		for _, svc := range []string{"login", "su", "sshd", "cron", ""} {
			msg := unlistedLoginServiceMessage(svc)
			if strings.Contains(msg, "root can list") || strings.Contains(msg, "can list it") {
				t.Errorf("service %q: message %q invites listing it", svc, msg)
			}
			if !strings.Contains(msg, "cannot be listed") {
				t.Errorf("service %q: message %q does not say it cannot be listed", svc, msg)
			}
		}
	})
}
