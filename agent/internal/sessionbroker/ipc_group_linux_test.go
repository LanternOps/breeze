//go:build linux

package sessionbroker

import (
	"errors"
	"strings"
	"testing"
)

type groupAdminFake struct{ calls []string }

func (f *groupAdminFake) run(name string, args ...string) error {
	f.calls = append(f.calls, name+" "+strings.Join(args, " "))
	return nil
}

func stubLinuxGroupSeams(t *testing.T, root bool, lookup func(string) (int, error)) *groupAdminFake {
	t.Helper()
	fake := &groupAdminFake{}
	oldRun, oldRoot, oldLookup := runGroupAdmin, isRoot, ipcGroupIDLookup
	t.Cleanup(func() { runGroupAdmin, isRoot, ipcGroupIDLookup = oldRun, oldRoot, oldLookup })
	runGroupAdmin = fake.run
	isRoot = func() bool { return root }
	ipcGroupIDLookup = lookup
	return fake
}

func missingGroup(string) (int, error) { return -1, errors.New("group: unknown group breeze") }
func breezeGID(string) (int, error)    { return 977, nil }

// #13075: a Linux install that never ran groupadd stayed without the socket
// group forever, because EnsureIPCGroup was a no-op off macOS.
func TestEnsureIPCGroupLinuxCreatesMissingGroup(t *testing.T) {
	fake := stubLinuxGroupSeams(t, true, missingGroup)
	if err := EnsureIPCGroup(); err != nil {
		t.Fatal(err)
	}
	if want := []string{"groupadd --system breeze"}; strings.Join(fake.calls, ";") != strings.Join(want, ";") {
		t.Fatalf("calls = %q, want %q", fake.calls, want)
	}
}

func TestEnsureIPCGroupLinuxLeavesExistingGroupAndNonRoot(t *testing.T) {
	if fake := stubLinuxGroupSeams(t, true, breezeGID); EnsureIPCGroup() != nil || len(fake.calls) != 0 {
		t.Fatalf("existing group: calls = %q", fake.calls)
	}
	if fake := stubLinuxGroupSeams(t, false, missingGroup); EnsureIPCGroup() != nil || len(fake.calls) != 0 {
		t.Fatalf("non-root: calls = %q", fake.calls)
	}
}
