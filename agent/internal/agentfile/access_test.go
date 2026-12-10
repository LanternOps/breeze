package agentfile

import "testing"

const (
	testSystem       = "S-1-5-18"
	testAdmins       = "S-1-5-32-544"
	testUsers        = "S-1-5-32-545"
	testAuthUsers    = "S-1-5-11"
	testStandardUser = "S-1-5-21-1000000000-2000000000-3000000000-1001"
	testFullAccess   = 0x001F01FF
	testReadExecute  = 0x001200A9
)

func trustedForTest(sid string) bool { return sid == testSystem || sid == testAdmins }

func ownFileSecurity() securityInfo {
	return securityInfo{Owner: testAdmins, DACLPresent: true, Entries: []aclEntry{
		{Type: aceAllowed, Mask: testFullAccess, SID: testSystem},
		{Type: aceAllowed, Mask: testFullAccess, SID: testAdmins},
		{Type: aceAllowed, Mask: testReadExecute, SID: testUsers},
	}}
}

// TestWritersRule: on Windows a file (and the folder that holds it) is the
// agent's own only when its owner is the agent's account and its access list
// lets no other account write, delete, rename it or change its security.
func TestWritersRule(t *testing.T) {
	cases := map[string]struct {
		edit func(*securityInfo)
		own  bool
	}{
		"system, administrators, users read": {edit: func(*securityInfo) {}, own: true},
		"owned by a standard account":        {edit: func(s *securityInfo) { s.Owner = testStandardUser }},
		"users may write data": {edit: func(s *securityInfo) {
			s.Entries = append(s.Entries, aclEntry{Type: aceAllowed, Mask: 0x00000002, SID: testUsers})
		}},
		"users may delete": {edit: func(s *securityInfo) {
			s.Entries = append(s.Entries, aclEntry{Type: aceAllowed, Mask: 0x00010000, SID: testUsers})
		}},
		"a standard account may change the access list": {edit: func(s *securityInfo) {
			s.Entries = append(s.Entries, aclEntry{Type: aceAllowed, Mask: 0x00040000, SID: testStandardUser})
		}},
		"signed-in accounts get generic write": {edit: func(s *securityInfo) {
			s.Entries = append(s.Entries, aclEntry{Type: aceAllowed, Mask: 0x40000000, SID: testAuthUsers})
		}},
		"a folder lets users remove its entries": {edit: func(s *securityInfo) {
			s.Entries = append(s.Entries, aclEntry{Type: aceAllowed, Mask: 0x00000040, SID: testUsers})
		}},
		"write for users only inherited by children": {edit: func(s *securityInfo) {
			s.Entries = append(s.Entries, aclEntry{Type: aceAllowed, Flags: aceInheritOnly, Mask: testFullAccess, SID: testUsers})
		}, own: true},
		"users denied": {edit: func(s *securityInfo) {
			s.Entries = append(s.Entries, aclEntry{Type: aceDenied, Mask: testFullAccess, SID: testUsers})
		}, own: true},
		"no access list (everyone full access)": {edit: func(s *securityInfo) { s.DACLPresent = false; s.Entries = nil }},
		"allow entry of another kind for users": {edit: func(s *securityInfo) {
			s.Entries = append(s.Entries, aclEntry{Type: 0x05, Mask: testReadExecute, SID: testUsers})
		}},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			sec := ownFileSecurity()
			tc.edit(&sec)
			err := checkWriters(`C:\ProgramData\Breeze\data\agent-rollback-state.json`, sec, trustedForTest)
			if tc.own != (err == nil) {
				t.Fatalf("own=%v, err=%v", tc.own, err)
			}
		})
	}
}

// TestReparseKinds: links, junctions and mount points are refused by kind;
// a file the operating system compressed in place is read through; every
// other kind is refused.
func TestReparseKinds(t *testing.T) {
	cases := map[string]struct {
		tag      uint32
		accepted bool
	}{
		"symbolic link":              {tag: 0xA000000C},
		"junction or mount point":    {tag: 0xA0000003},
		"compressed in place":        {tag: 0x80000017, accepted: true},
		"deduplicated":               {tag: 0x80000013},
		"cloud placeholder":          {tag: 0x9000001A},
		"app execution alias":        {tag: 0x8000001B},
		"unknown kind naming a path": {tag: 0x2000ABCD},
		"unknown kind":               {tag: 0x0000ABCD},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			if err := reparseKindAccepted("file", tc.tag); tc.accepted != (err == nil) {
				t.Fatalf("accepted=%v, err=%v", tc.accepted, err)
			}
		})
	}
}
