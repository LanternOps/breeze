package bmr

import (
	"slices"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// systemSIDs are SYSTEM, Administrators and TrustedInstaller.
var systemSIDs = []string{"S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"}

var ownAccount = sync.OnceValue(func() string {
	sid, _ := processAccountSID() // "" is no account.
	return sid
})

func ownerOfSID(sid *windows.SID) string {
	s := sid.String()
	if slices.Contains(systemSIDs, s) || s != "" && s == ownAccount() {
		return systemOwner
	}
	return s
}

// createsHere is what an account needs of a folder to put a link in it, or
// to get that right.
const createsHere = windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA | 0x40 /* FILE_DELETE_CHILD */ |
	windows.WRITE_DAC | windows.WRITE_OWNER | windows.GENERIC_WRITE | windows.GENERIC_ALL

// pathOwner returns the owner of the file or folder that path leads to, and
// others who can create something in it. The owner alone does not tell: the
// profile folder of a user can belong to the system. A var for tests.
var pathOwner = func(path string) (owner string, others []string, err error) {
	sd, err := windows.GetNamedSecurityInfo(extendedPath(path), windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return "", nil, err
	}
	sid, _, err := sd.Owner()
	if err != nil {
		return "", nil, err
	}
	owner = unknownOwner
	if sid != nil {
		owner = ownerOfSID(sid)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return "", nil, err
	}
	if dacl == nil { // Everybody may do everything.
		return owner, []string{unknownOwner}, nil
	}
	for i := range uint32(dacl.AceCount) {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return "", nil, err
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 || ace.Mask&createsHere == 0 {
			continue
		}
		who := ownerOfSID((*windows.SID)(unsafe.Pointer(&ace.SidStart)))
		if who == "S-1-3-4" { // OWNER RIGHTS: the owner, who is known.
			continue
		}
		if who != systemOwner && !slices.Contains(others, who) {
			others = append(others, who)
		}
	}
	return owner, others, nil
}
