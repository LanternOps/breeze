package config

import (
	"errors"
	"testing"
)

// TestDataRootEntryDecision: an entry directly in the Windows data folder
// that the service account (or an administrator) did not write is set aside,
// not re-owned and kept. An owner that cannot be checked is left untouched
// and decided on the next start. Links stay with the existing sweep, which
// removes them.
func TestDataRootEntryDecision(t *testing.T) {
	trustedDACL := []programDataACE{{Type: aceTypeAccessAllowed, SID: sidLocalSystem, Mask: 0x1F01FF}}
	userWritable := append(append([]programDataACE(nil), trustedDACL...), programDataACE{Type: aceTypeAccessAllowed, SID: "S-1-5-32-545", Mask: 0x1201BF})
	for _, tc := range []struct {
		name string
		sec  programDataPathSecurity
		fn   func(string) (bool, error)
		want dataRootEntryAction
	}{
		{"written by SYSTEM", programDataPathSecurity{Exists: true, OwnerSID: sidLocalSystem, DACLPresent: true, ACEs: trustedDACL}, nil, dataRootKeep},
		{"written by Administrators", programDataPathSecurity{Exists: true, OwnerSID: sidAdministrators, DACLPresent: true, ACEs: trustedDACL}, nil, dataRootKeep},
		{"SYSTEM file with the old permissive access rule", programDataPathSecurity{Exists: true, OwnerSID: sidLocalSystem, DACLPresent: true, ACEs: userWritable}, nil, dataRootKeep},
		{"written by an administrator account", programDataPathSecurity{Exists: true, OwnerSID: testAdminMemberSID, DACLPresent: true, ACEs: trustedDACL}, func(string) (bool, error) { return true, nil }, dataRootKeep},
		{"written by a standard user", programDataPathSecurity{Exists: true, OwnerSID: testUserSID, DACLPresent: true, ACEs: userWritable}, func(string) (bool, error) { return false, nil }, dataRootSetAside},
		{"owner account no longer exists", programDataPathSecurity{Exists: true, OwnerSID: testUserSID, DACLPresent: true}, func(string) (bool, error) { return false, errAccountNotFound }, dataRootSetAside},
		{"no owner", programDataPathSecurity{Exists: true, DACLPresent: true}, nil, dataRootSetAside},
		{"permissions deny the agent", programDataPathSecurity{Exists: true, Unreadable: true}, nil, dataRootSetAside},
		{"owner cannot be checked", programDataPathSecurity{Exists: true, OwnerSID: testUserSID, DACLPresent: true}, func(string) (bool, error) { return false, errors.New("the domain is unreachable") }, dataRootUndecided},
		{"a link", programDataPathSecurity{Exists: true, Reparse: true, NameSurrogate: true}, nil, dataRootKeep},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stubAdminLookup(t, func(sid string) (bool, error) {
				if tc.fn == nil {
					t.Fatalf("looked up %s, which needs no lookup", sid)
				}
				return tc.fn(sid)
			})
			if got := dataRootEntryDecision(tc.sec); got != tc.want {
				t.Errorf("decision = %v, want %v", got, tc.want)
			}
		})
	}
}

// TestStaleDataRootAsideFolders: only the newest few set-aside folders of
// the data folder are kept; older ones are named for removal, and folders
// that are not set-aside folders of this data folder are never named.
func TestStaleDataRootAsideFolders(t *testing.T) {
	dataDir := `C:\ProgramData\Breeze\data`
	names := []string{
		"data.untrusted-20200101T000000.000000000Z",
		"data.untrusted-20200103T000000.000000000Z",
		"data.untrusted-20200102T000000.000000000Z",
		"data.untrusted-20200105T000000.000000000Z",
		"data.untrusted-20200104T000000.000000000Z",
		"data",
		"logs",
		"data.untrusted",
		"database.untrusted-20190101T000000.000000000Z",
		// The set-aside prefix with an ending the agent never writes.
		"data.untrusted-2019-manual-backup",
		"data.untrusted-20190101T000000.000000000Z.old",
	}
	got := staleDataRootAsideNames(dataDir, names)
	want := []string{"data.untrusted-20200101T000000.000000000Z", "data.untrusted-20200102T000000.000000000Z"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("stale = %v, want %v", got, want)
	}
	if got := staleDataRootAsideNames(dataDir, names[:3]); len(got) != 0 {
		t.Fatalf("stale with only three set-aside folders = %v, want none", got)
	}
}

// TestDataRootRecordWithLooseAccessIsSetAside: the files whose content
// decides what rollback recovery does (the state, the note of the begun
// rollback, the swap journal) are set aside when another account could have
// changed them, even when SYSTEM owns them; repairing their access in place
// would keep whatever was written before the repair. Other files with a
// trusted owner keep the in-place repair.
func TestDataRootRecordWithLooseAccessIsSetAside(t *testing.T) {
	stubAdminLookup(t, func(sid string) (bool, error) {
		t.Fatalf("looked up %s, which needs no lookup", sid)
		return false, nil
	})
	trustedDACL := []programDataACE{{Type: aceTypeAccessAllowed, SID: sidLocalSystem, Mask: 0x1F01FF}}
	userWritable := append(append([]programDataACE(nil), trustedDACL...), programDataACE{Type: aceTypeAccessAllowed, SID: "S-1-5-32-545", Mask: 0x1201BF})
	loose := programDataPathSecurity{Exists: true, OwnerSID: sidLocalSystem, DACLPresent: true, ACEs: userWritable}
	tight := programDataPathSecurity{Exists: true, OwnerSID: sidLocalSystem, DACLPresent: true, ACEs: trustedDACL}
	for _, name := range []string{"agent-rollback-state.json", "agent-rollback-begun.json", "agent-rollback-swap.json", "Agent-Rollback-State.json"} {
		if got := dataRootEntryDecisionFor(name, loose); got != dataRootSetAside {
			t.Errorf("%s with loose access: decision = %v, want set aside", name, got)
		}
		if got := dataRootEntryDecisionFor(name, tight); got != dataRootKeep {
			t.Errorf("%s with the agent's access: decision = %v, want keep", name, got)
		}
	}
	compressed := loose
	compressed.Reparse = true // compressed in place: a reparse point that is not a link
	if got := dataRootEntryDecisionFor("agent-rollback-state.json", compressed); got != dataRootSetAside {
		t.Errorf("compressed record with loose access: decision = %v, want set aside", got)
	}
	if got := dataRootEntryDecisionFor("desktop-fence-state.json", loose); got != dataRootKeep {
		t.Errorf("other file with loose access: decision = %v, want keep (repaired in place)", got)
	}
}
