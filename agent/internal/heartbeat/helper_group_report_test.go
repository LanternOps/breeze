package heartbeat

import (
	"reflect"
	"testing"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// After a reconcile adds accounts, the desktop helper of each newly added uid
// is restarted once, so a helper launchd started before the account joined
// the breeze group picks the group up. Nothing else is restarted.
func TestRestartHelpersOfAddedMembers(t *testing.T) {
	f := &fakeLaunchd{codes: map[string][]int{}}
	f.codes["kickstart -k"] = []int{0, 0, 3}
	got := restartHelpersOfAddedMembers(f.reviver(), []int{501, 502, 501, 0, 88, 503})
	assertCalls(t, f,
		"kickstart -k gui/501/com.breeze.desktop-helper-user",
		"kickstart -k gui/502/com.breeze.desktop-helper-user",
		"kickstart -k gui/503/com.breeze.desktop-helper-user",
	)
	if want := map[string]bool{"501": true, "502": true}; !reflect.DeepEqual(got, want) {
		t.Fatalf("restarted = %v, want %v (503's kickstart failed)", got, want)
	}
}

func TestApplyIPCGroupReconcileRestartsOnlyAddedAccounts(t *testing.T) {
	t.Run("one account added", func(t *testing.T) {
		f := &fakeLaunchd{codes: map[string][]int{}}
		res := sessionbroker.IPCGroupReconcileResult{
			Added:           []string{"bob"},
			AddedUIDs:       []int{502},
			Removed:         []string{"carol"},
			AwaitingRemoval: []string{"dave"},
			RemovalVetoed:   []string{"erin"},
		}
		got := applyIPCGroupReconcile(res, &ipcGroupNotices{}, f.reviver())
		assertCalls(t, f, "kickstart -k gui/502/com.breeze.desktop-helper-user")
		if !reflect.DeepEqual(got, map[string]bool{"502": true}) {
			t.Fatalf("restarted = %v, want [502]", got)
		}
	})
	t.Run("nothing added restarts nothing", func(t *testing.T) {
		f := &fakeLaunchd{codes: map[string][]int{}}
		res := sessionbroker.IPCGroupReconcileResult{
			Refused:     []sessionbroker.RefusedSessionOwner{{UID: 504, Reason: "the account name contains ':'"}},
			Unconfirmed: []int{777},
		}
		if got := applyIPCGroupReconcile(res, &ipcGroupNotices{}, f.reviver()); len(got) != 0 {
			t.Fatalf("restarted = %v, want none", got)
		}
		assertCalls(t, f)
	})
}

// A refused or unconfirmed session owner is logged once per agent process.
func TestIPCGroupNoticesOncePerUID(t *testing.T) {
	n := &ipcGroupNotices{}
	if !n.first("refused", 504) {
		t.Fatal("first notice for uid 504 not reported")
	}
	if n.first("refused", 504) {
		t.Fatal("second notice for uid 504 reported again")
	}
	if !n.first("unconfirmed", 504) {
		t.Fatal("a different notice for the same uid was suppressed")
	}
	if !n.first("refused", 505) {
		t.Fatal("first notice for uid 505 not reported")
	}
}

// A helper restarted because its account was just added is not restarted a
// second time by the caller that goes on to start or revive helpers.
func TestWithoutUIDs(t *testing.T) {
	got := withoutUIDs([]string{"501", "502", "503"}, map[string]bool{"502": true})
	if !reflect.DeepEqual(got, []string{"501", "503"}) {
		t.Fatalf("withoutUIDs = %q, want [501 503]", got)
	}
	if got := withoutUIDs([]string{"501"}, nil); !reflect.DeepEqual(got, []string{"501"}) {
		t.Fatalf("withoutUIDs with nothing to skip = %q", got)
	}
}
