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

func uidHelper(t *testing.T, id string, uid uint32, age time.Duration) *Session {
	t.Helper()
	s, client := newTestUserSession(t, id, id, time.Now().Add(-age))
	t.Cleanup(func() { _ = client.Close() })
	s.UID = uid
	return s
}

func TestLinuxRunAsUserGoesToConsoleUserNotNewestHelper(t *testing.T) {
	console := uidHelper(t, "console", 1000, 20*time.Minute)
	other := uidHelper(t, "other", 1001, time.Minute)
	b := linuxRunAsUserBroker(t, 1000, true, console, other)

	if got := b.preferredRunAsUserSessionForOS("linux"); got != console {
		t.Fatalf("got %v, want the console user's helper", got)
	}
}

func TestLinuxRunAsUserRefusesWhenOnlyAnotherUserHasAHelper(t *testing.T) {
	logs := captureLogs(t)
	other := uidHelper(t, "other", 1001, time.Minute)
	b := linuxRunAsUserBroker(t, 1000, true, other)

	if got := b.preferredRunAsUserSessionForOS("linux"); got != nil {
		t.Fatalf("got %q, want nil", got.SessionID)
	}
	if !strings.Contains(logs.String(), "run_as_user delivery suppressed") {
		t.Fatalf("expected a suppression warning, got logs:\n%s", logs.String())
	}
}

func TestLinuxRunAsUserGreeterOnSeatDeliversNowhere(t *testing.T) {
	user := uidHelper(t, "user", 1000, time.Minute)
	b := linuxRunAsUserBroker(t, 120, true, user) // display-manager greeter owns seat0

	if got := b.preferredRunAsUserSessionForOS("linux"); got != nil {
		t.Fatalf("got %q, want nil while the greeter holds the seat", got.SessionID)
	}
}

func TestLinuxRunAsUserUnknownConsoleSingleUserPicksNewest(t *testing.T) {
	older := uidHelper(t, "older", 1000, 20*time.Minute)
	newer := uidHelper(t, "newer", 1000, time.Minute)
	b := linuxRunAsUserBroker(t, 0, false, older, newer)

	if got := b.preferredRunAsUserSessionForOS("linux"); got != newer {
		t.Fatalf("got %v, want the newest helper of the only user", got)
	}
}

func TestLinuxRunAsUserUnknownConsoleTwoUsersRefuses(t *testing.T) {
	logs := captureLogs(t)
	a := uidHelper(t, "a", 1000, 20*time.Minute)
	c := uidHelper(t, "c", 1001, time.Minute)
	b := linuxRunAsUserBroker(t, 0, false, a, c)

	if got := b.preferredRunAsUserSessionForOS("linux"); got != nil {
		t.Fatalf("got %q, want nil when two users have helpers and the console is unknown", got.SessionID)
	}
	if !strings.Contains(logs.String(), "run_as_user delivery refused") {
		t.Fatalf("expected a refusal warning, got logs:\n%s", logs.String())
	}
}

func darwinRunAsUserBroker(consoleUser string, helpers ...*Session) *Broker {
	b := &Broker{sessions: map[string]*Session{}, byIdentity: map[string][]*Session{}, consoleUser: consoleUser}
	for _, s := range helpers {
		b.sessions[s.SessionID] = s
	}
	return b
}

func TestDarwinRunAsUserGoesToConsoleUserNotNewestHelper(t *testing.T) {
	alice := uidHelper(t, "alice", 501, 20*time.Minute)
	bob := uidHelper(t, "bob", 502, time.Minute) // fast-switched, newer
	b := darwinRunAsUserBroker("alice", alice, bob)

	if got := b.preferredRunAsUserSessionForOS("darwin"); got != alice {
		t.Fatalf("got %v, want the console user's helper", got)
	}
}

func TestDarwinRunAsUserAtLoginWindowDeliversNowhere(t *testing.T) {
	alice := uidHelper(t, "alice", 501, time.Minute)
	b := darwinRunAsUserBroker("loginwindow", alice)

	if got := b.preferredRunAsUserSessionForOS("darwin"); got != nil {
		t.Fatalf("got %q, want nil at the login window", got.SessionID)
	}
}

func TestDarwinRunAsUserUnknownConsoleTwoUsersRefuses(t *testing.T) {
	alice := uidHelper(t, "alice", 501, 20*time.Minute)
	bob := uidHelper(t, "bob", 502, time.Minute)
	b := darwinRunAsUserBroker("", alice, bob)

	if got := b.preferredRunAsUserSessionForOS("darwin"); got != nil {
		t.Fatalf("got %q, want nil when two users have helpers and the console is unknown", got.SessionID)
	}
}
