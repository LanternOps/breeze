//go:build !windows

package sessionbroker

// Tests for the second source the breeze-group rule reads: whether launchd
// holds a graphical (per-user login) domain for a uid. Unlike the session
// list, that answer carries no text a user can choose, so the list alone
// never adds an account, and no account is removed while launchd may still
// hold a graphical session for it.

import (
	"errors"
	"os/exec"
	"reflect"
	"testing"
)

func TestGraphicalSessionAddNeedsLaunchdConfirmation(t *testing.T) {
	tests := []struct {
		name            string
		sys             fakeSessionSystem
		want            []string
		wantComplete    bool
		wantUnconfirmed []int
	}{
		{
			name: "a session-list owner launchd confirms is added",
			sys:  fakeSessionSystem{ownerUID: 501, state: scutilTwoSessions},
			want: []string{"alice", "bob"}, wantComplete: true,
		},
		{
			name: "a session-list owner without a graphical domain is not added and the answer is incomplete",
			sys:  fakeSessionSystem{ownerUID: 501, state: scutilTwoSessions, gui: map[int]GUISessionState{501: GUISessionPresent}},
			want: []string{"alice"}, wantComplete: false, wantUnconfirmed: []int{502},
		},
		{
			name: "a launchd check that gives no answer does not add",
			sys: fakeSessionSystem{ownerUID: 501, state: scutilTwoSessions,
				gui: map[int]GUISessionState{501: GUISessionPresent, 502: GUISessionUnknown}},
			want: []string{"alice"}, wantComplete: false, wantUnconfirmed: []int{502},
		},
		{
			name: "the console owner is added on the console's word alone",
			sys:  fakeSessionSystem{ownerUID: 501, state: scutilOneSession, gui: map[int]GUISessionState{}},
			want: []string{"alice"}, wantComplete: true,
		},
		{
			name: "with the console owner unreadable every listed owner needs launchd",
			sys: fakeSessionSystem{ownerErr: errFakeQuery, state: scutilTwoSessions,
				gui: map[int]GUISessionState{502: GUISessionPresent}},
			want: []string{"bob"}, wantComplete: false, wantUnconfirmed: []int{501},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			tc.sys.usernames = testUsernames
			got, err := ResolveGraphicalSessionUsers(tc.sys)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !reflect.DeepEqual(got.Usernames, tc.want) {
				t.Errorf("Usernames = %q, want %q", got.Usernames, tc.want)
			}
			if got.Complete != tc.wantComplete {
				t.Errorf("Complete = %v, want %v", got.Complete, tc.wantComplete)
			}
			if !reflect.DeepEqual(got.Unconfirmed, tc.wantUnconfirmed) {
				t.Errorf("Unconfirmed = %v, want %v", got.Unconfirmed, tc.wantUnconfirmed)
			}
		})
	}
}

// bob is recorded and the session list leaves him out (only alice is listed),
// so the two-answer rule alone would remove him. launchd decides whether it
// may.
func TestReconcileRemovalVetoedWhileLaunchdShowsASession(t *testing.T) {
	interval := IPCGroupRemovalConfirmInterval
	honest := fakeSessionSystem{ownerUID: 501, state: scutilOneSession, usernames: testUsernames}
	withGUI := func(st GUISessionState) fakeSessionSystem {
		s := honest
		s.gui = map[int]GUISessionState{501: GUISessionPresent, 502: st}
		return s
	}

	never := func(t *testing.T, sys fakeSessionSystem) {
		t.Helper()
		clock := newFakeClock()
		confirm := newTestConfirmation(clock)
		g, r := newFakeGroup("alice", "bob"), &fakeRecord{names: []string{"alice", "bob"}}
		for i := range 4 {
			res, err := ReconcileIPCGroupMembers(sys, g, r, confirm)
			if err != nil {
				t.Fatal(err)
			}
			if len(res.Removed) != 0 || !g.members["bob"] {
				t.Fatalf("reconcile %d removed %q; bob may still be signed in", i, res.Removed)
			}
			if len(res.AwaitingRemoval) != 0 {
				t.Fatalf("reconcile %d: AwaitingRemoval = %q, want none", i, res.AwaitingRemoval)
			}
			if !reflect.DeepEqual(res.RemovalVetoed, []string{"bob"}) {
				t.Fatalf("reconcile %d: RemovalVetoed = %q, want [bob]", i, res.RemovalVetoed)
			}
			clock.advance(interval)
		}
	}

	t.Run("launchd holds a graphical session for the account", func(t *testing.T) {
		never(t, withGUI(GUISessionPresent))
	})
	t.Run("launchd cannot tell", func(t *testing.T) {
		never(t, withGUI(GUISessionUnknown))
	})
	t.Run("the account's uid cannot be looked up", func(t *testing.T) {
		s := honest
		s.uidErr = map[string]error{"bob": errors.New("directory unavailable")}
		never(t, s)
	})

	t.Run("launchd shows no graphical session: removed after two answers", func(t *testing.T) {
		clock := newFakeClock()
		confirm := newTestConfirmation(clock)
		g, r := newFakeGroup("alice", "bob"), &fakeRecord{names: []string{"alice", "bob"}}
		sys := withGUI(GUISessionAbsent)
		if res, _ := ReconcileIPCGroupMembers(sys, g, r, confirm); len(res.Removed) != 0 {
			t.Fatalf("first answer removed %q", res.Removed)
		}
		clock.advance(interval)
		if res, _ := ReconcileIPCGroupMembers(sys, g, r, confirm); !reflect.DeepEqual(res.Removed, []string{"bob"}) {
			t.Fatalf("Removed = %q, want [bob]", res.Removed)
		}
	})

	t.Run("an account that no longer exists is removed after two answers", func(t *testing.T) {
		clock := newFakeClock()
		confirm := newTestConfirmation(clock)
		g, r := newFakeGroup("alice", "ghost"), &fakeRecord{names: []string{"alice", "ghost"}}
		if res, _ := ReconcileIPCGroupMembers(honest, g, r, confirm); len(res.Removed) != 0 {
			t.Fatalf("first answer removed %q", res.Removed)
		}
		clock.advance(interval)
		if res, _ := ReconcileIPCGroupMembers(honest, g, r, confirm); !reflect.DeepEqual(res.Removed, []string{"ghost"}) {
			t.Fatalf("Removed = %q, want [ghost]", res.Removed)
		}
	})

	t.Run("a veto between two answers starts the wait again", func(t *testing.T) {
		clock := newFakeClock()
		confirm := newTestConfirmation(clock)
		g, r := newFakeGroup("alice", "bob"), &fakeRecord{names: []string{"alice", "bob"}}
		steps := []struct {
			sys         fakeSessionSystem
			wantRemoved bool
		}{
			{honest, false},
			{withGUI(GUISessionPresent), false},
			{honest, false},
			{honest, true},
		}
		for i, st := range steps {
			res, _ := ReconcileIPCGroupMembers(st.sys, g, r, confirm)
			if removed := reflect.DeepEqual(res.Removed, []string{"bob"}); removed != st.wantRemoved {
				t.Fatalf("step %d: Removed = %q, want removed = %v", i, res.Removed, st.wantRemoved)
			}
			clock.advance(interval)
		}
	})
}

// Only a launchctl that ran to completion answers; exit 0 is a domain, exit
// 112 ("could not find domain") is none, and anything else is no answer: any
// other failing exit status says nothing about the domain.
func TestGUISessionStateFromRun(t *testing.T) {
	run := func(script string) error { return exec.Command("/bin/sh", "-c", script).Run() }
	tests := []struct {
		name     string
		err      error
		timedOut bool
		want     GUISessionState
	}{
		{"exit 0", run("exit 0"), false, GUISessionPresent},
		{"exit 112 (could not find domain)", run("exit 112"), false, GUISessionAbsent},
		{"exit 1", run("exit 1"), false, GUISessionUnknown},
		{"exit 5 (input/output error)", run("exit 5"), false, GUISessionUnknown},
		{"exit 113", run("exit 113"), false, GUISessionUnknown},
		{"killed by a signal", run("kill -9 $$"), false, GUISessionUnknown},
		{"could not be started", exec.Command("/nonexistent/launchctl").Run(), false, GUISessionUnknown},
		{"timed out", run("exit 112"), true, GUISessionUnknown},
		{"timed out after exit 0", nil, true, GUISessionUnknown},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := guiSessionStateFromRun(tc.err, tc.timedOut); got != tc.want {
				t.Fatalf("guiSessionStateFromRun(%v, %v) = %v, want %v", tc.err, tc.timedOut, got, tc.want)
			}
		})
	}
}
