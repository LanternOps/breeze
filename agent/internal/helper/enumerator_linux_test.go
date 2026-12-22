//go:build linux

package helper

import (
	"context"
	"testing"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

type fakeDetector struct {
	sessions []sessionbroker.DetectedSession
}

func (f fakeDetector) ListSessions() ([]sessionbroker.DetectedSession, error) { return f.sessions, nil }
func (f fakeDetector) WatchSessions(context.Context) <-chan sessionbroker.SessionEvent {
	return nil
}

// A login-screen greeter has a display but no user to run Assist for; Assist
// cannot start there and the agent would retry it on every tick.
func TestLinuxEnumeratorSkipsGreeterSessions(t *testing.T) {
	e := &linuxEnumerator{detector: fakeDetector{sessions: []sessionbroker.DetectedSession{
		{UID: 120, Username: "lightdm", Display: ":0", State: "active", Class: "greeter", Seat: "seat0"},
		{UID: 1000, Username: "jeff", Display: ":0", State: "active", Class: "user", Seat: "seat0"},
	}}}

	got := e.ActiveSessions()
	if len(got) != 1 || got[0].UID != 1000 {
		t.Fatalf("ActiveSessions() = %+v, want only uid 1000", got)
	}
}

// Assist refuses to spawn into a remote (xrdp) session, so a uid whose only
// session is remote would hit a refused spawn on every tick. A uid with a
// remote session listed before its local one must still be enumerated.
func TestLinuxEnumeratorSkipsRemoteSessions(t *testing.T) {
	e := &linuxEnumerator{detector: fakeDetector{sessions: []sessionbroker.DetectedSession{
		{UID: 1001, Username: "rdponly", Display: ":10", State: "active", Class: "user", IsRemote: true, Seat: "seat0"},
		{UID: 1000, Username: "jeff", Display: ":10", State: "active", Class: "user", IsRemote: true, Seat: "seat0"},
		{UID: 1000, Username: "jeff", Display: ":0", State: "active", Class: "user", Seat: "seat0"},
	}}}

	got := e.ActiveSessions()
	if len(got) != 1 || got[0].UID != 1000 {
		t.Fatalf("ActiveSessions() = %+v, want only uid 1000", got)
	}
}

// The broker picks the consent prompt's renderer machine-wide off Windows, so
// a switched-away user's Assist could be asked to answer the console user's
// remote-support prompt. Only the session in front of seat0 gets an Assist.
func TestLinuxEnumeratorOnlyListsTheActiveConsoleSession(t *testing.T) {
	e := &linuxEnumerator{detector: fakeDetector{sessions: []sessionbroker.DetectedSession{
		{UID: 1001, Username: "switchedaway", Display: ":1", State: "online", Class: "user", Seat: "seat0"},
		{UID: 1002, Username: "otherseat", Display: ":2", State: "active", Class: "user", Seat: "seat1"},
		{UID: 1003, Username: "noseat", Display: ":3", State: "active", Class: "user"},
		{UID: 1000, Username: "jeff", Display: ":0", State: "active", Class: "user", Seat: "seat0"},
	}}}

	got := e.ActiveSessions()
	if len(got) != 1 || got[0].UID != 1000 {
		t.Fatalf("ActiveSessions() = %+v, want only uid 1000", got)
	}
}
