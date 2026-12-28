package config

import (
	"errors"
	"testing"
)

const (
	testFullAccess      = 0x001F01FF
	testStandardUserSID = "S-1-5-21-1000000000-2000000000-3000000000-1001"
	testBuiltinUsersSID = "S-1-5-32-545"
)

func agentAsideFolderSecurity() programDataPathSecurity {
	return programDataPathSecurity{Exists: true, OwnerSID: sidAdministrators, DACLPresent: true, ACEs: []programDataACE{
		{Type: aceTypeAccessAllowed, Flags: 0x03, Mask: testFullAccess, SID: sidLocalSystem},
		{Type: aceTypeAccessAllowed, Flags: 0x03, Mask: testFullAccess, SID: sidAdministrators},
	}}
}

// TestDataRootAsideFolderOwnedByAgent: a folder with the set-aside name is
// the agent's own only when it carries what the agent gives the folders it
// makes: a SYSTEM or Administrators owner and a protected access list that
// lets no one else add, change or remove anything in it.
func TestDataRootAsideFolderOwnedByAgent(t *testing.T) {
	cases := map[string]struct {
		edit      func(*programDataPathSecurity)
		protected bool
		own       bool
	}{
		"made by the agent":          {edit: func(*programDataPathSecurity) {}, protected: true, own: true},
		"owned by SYSTEM":            {edit: func(s *programDataPathSecurity) { s.OwnerSID = sidLocalSystem }, protected: true, own: true},
		"made by a standard account": {edit: func(s *programDataPathSecurity) { s.OwnerSID = testStandardUserSID }, protected: true},
		"access list inherited":      {edit: func(*programDataPathSecurity) {}},
		"users may add entries": {edit: func(s *programDataPathSecurity) {
			s.ACEs = append(s.ACEs, programDataACE{Type: aceTypeAccessAllowed, Mask: 0x00000002, SID: testBuiltinUsersSID})
		}, protected: true},
		"no access list": {edit: func(s *programDataPathSecurity) { s.DACLPresent = false; s.ACEs = nil }, protected: true},
		"a link":         {edit: func(s *programDataPathSecurity) { s.Reparse, s.NameSurrogate = true, true }, protected: true},
		"users may read": {edit: func(s *programDataPathSecurity) {
			s.ACEs = append(s.ACEs, programDataACE{Type: aceTypeAccessAllowed, Mask: 0x001200A9, SID: testBuiltinUsersSID})
		}, protected: true, own: true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			sec := agentAsideFolderSecurity()
			tc.edit(&sec)
			err := checkDataRootAsideFolder(`C:\ProgramData\Breeze\data.untrusted-20200101T000000.000000000Z`, sec, tc.protected)
			if tc.own != (err == nil) {
				t.Fatalf("own=%v, err=%v", tc.own, err)
			}
		})
	}
}

// TestDataRootAsideFoldersPrunesOnlyTheAgentsOwn: only folders the agent
// made are pruned; a folder with the set-aside name that it did not make is
// left in place, reported, and not counted toward the folders kept.
func TestDataRootAsideFoldersPrunesOnlyTheAgentsOwn(t *testing.T) {
	dataDir := `C:\ProgramData\Breeze\data`
	names := []string{
		"data.untrusted-20200101T000000.000000000Z",
		"data.untrusted-20200102T000000.000000000Z",
		"data.untrusted-20200103T000000.000000000Z",
		"data.untrusted-20200104T000000.000000000Z",
		"data.untrusted-20200105T000000.000000000Z",
		"data.untrusted-9",                  // sorts newest, made by another account
		"data.untrusted-2019-manual-backup", // sorts oldest, an ending the agent never writes
		"data",
	}
	notOurs := errors.New("not made by the agent")
	check := func(name string) error {
		if name == "data.untrusted-20200101T000000.000000000Z" || name == "data.untrusted-9" {
			return notOurs
		}
		return nil
	}
	remove, left := dataRootAsideToRemove(dataDir, names, check)
	want := []string{"data.untrusted-20200102T000000.000000000Z"}
	if len(remove) != len(want) || remove[0] != want[0] {
		t.Fatalf("remove = %v, want %v", remove, want)
	}
	if len(left) != 3 || left[0] != "data.untrusted-2019-manual-backup" || left[1] != "data.untrusted-20200101T000000.000000000Z" || left[2] != "data.untrusted-9" {
		t.Fatalf("left = %v, want the three folders the agent did not make", left)
	}
}
