package bmr

import (
	"slices"
	"strings"

	"golang.org/x/sys/windows"
)

// systemSIDs are SYSTEM, Administrators and TrustedInstaller.
var systemSIDs = []string{"S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"}

// ownerOf returns the owner of what stands at path, a link or junction itself
// not followed. A var for tests.
var ownerOf = func(path string) string {
	name, err := windows.UTF16PtrFromString(extendedPath(path))
	if err != nil {
		return unknownOwner
	}
	h, err := windows.CreateFile(name, windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return unknownOwner
	}
	defer func() { _ = windows.CloseHandle(h) }() // Read-only.
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return unknownOwner
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || owner.String() == "" {
		return unknownOwner
	}
	sid := owner.String()
	own, _ := processAccountSID()
	administrator := strings.HasPrefix(sid, "S-1-5-21-") && strings.HasSuffix(sid, "-500") // The built-in account.
	if slices.Contains(systemSIDs, sid) || sid == own || administrator {
		return systemOwner
	}
	return sid
}
