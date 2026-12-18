package sessionbroker

import (
	"strings"
	"testing"
	"time"
)

// linuxRunAsUserBroker builds a broker holding one run_as_user helper per
// (uid, age) pair and a fixed answer for the seat0 owner lookup.
func linuxRunAsUserBroker(t *testing.T, consoleUID uint32, known bool, helpers ...*Session) *Broker {
	t.Helper()
	b := &Broker{
		sessions:          map[string]*Session{},
		byIdentity:        map[string][]*Session{},
		linuxConsoleUIDFn: func() (uint32, bool) { return consoleUID, known },
	}
	for _, s := range helpers {
		b.sessions[s.SessionID] = s
	}
	return b
}

func linuxHelper(t *testing.T, id string, uid uint32, age time.Duration) *Session {
	t.Helper()
	s, client := newTestUserSession(t, id, id, time.Now().Add(-age))
	t.Cleanup(func() { _ = client.Close() })
	s.UID = uid
	return s
}

func TestLinuxRunAsUserGoesToConsoleUserNotNewestHelper(t *testing.T) {
	console := linuxHelper(t, "console", 1000, 20*time.Minute)
	other := linuxHelper(t, "other", 1001, time.Minute)
	b := linuxRunAsUserBroker(t, 1000, true, console, other)

	if got := b.preferredRunAsUserSessionForOS("linux"); got != console {
		t.Fatalf("got %v, want the console user's helper", got)
	}
}

func TestLinuxRunAsUserRefusesWhenOnlyAnotherUserHasAHelper(t *testing.T) {
	logs := captureLogs(t)
	other := linuxHelper(t, "other", 1001, time.Minute)
	b := linuxRunAsUserBroker(t, 1000, true, other)

	if got := b.preferredRunAsUserSessionForOS("linux"); got != nil {
		t.Fatalf("got %q, want nil", got.SessionID)
	}
	if !strings.Contains(logs.String(), "run_as_user delivery suppressed") {
		t.Fatalf("expected a suppression warning, got logs:\n%s", logs.String())
	}
}

func TestLinuxRunAsUserGreeterOnSeatDeliversNowhere(t *testing.T) {
	user := linuxHelper(t, "user", 1000, time.Minute)
	b := linuxRunAsUserBroker(t, 120, true, user) // display-manager greeter owns seat0

	if got := b.preferredRunAsUserSessionForOS("linux"); got != nil {
		t.Fatalf("got %q, want nil while the greeter holds the seat", got.SessionID)
	}
}

func TestLinuxRunAsUserUnknownConsoleSingleUserPicksNewest(t *testing.T) {
	older := linuxHelper(t, "older", 1000, 20*time.Minute)
	newer := linuxHelper(t, "newer", 1000, time.Minute)
	b := linuxRunAsUserBroker(t, 0, false, older, newer)

	if got := b.preferredRunAsUserSessionForOS("linux"); got != newer {
		t.Fatalf("got %v, want the newest helper of the only user", got)
	}
}

func TestLinuxRunAsUserUnknownConsoleTwoUsersRefuses(t *testing.T) {
	logs := captureLogs(t)
	a := linuxHelper(t, "a", 1000, 20*time.Minute)
	c := linuxHelper(t, "c", 1001, time.Minute)
	b := linuxRunAsUserBroker(t, 0, false, a, c)

	if got := b.preferredRunAsUserSessionForOS("linux"); got != nil {
		t.Fatalf("got %q, want nil when two users have helpers and the console is unknown", got.SessionID)
	}
	if !strings.Contains(logs.String(), "run_as_user delivery refused") {
		t.Fatalf("expected a refusal warning, got logs:\n%s", logs.String())
	}
}
