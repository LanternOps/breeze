//go:build windows

package updater

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ownFile reports whether the file belongs to the user the agent runs as, or to
// the owner that Windows gives to the files this process creates. For the
// LocalSystem service that owner is the Administrators group.
func ownFile(path string, _ os.FileInfo) bool {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return false
	}
	token := windows.GetCurrentProcessToken()
	if user, err := token.GetTokenUser(); err == nil && owner.Equals(user.User.Sid) {
		return true
	}
	created, err := defaultOwner(token)
	return err == nil && owner.Equals(created)
}

// defaultOwner is the owner of new files that name none (TOKEN_OWNER).
func defaultOwner(token windows.Token) (*windows.SID, error) {
	var size uint32
	err := windows.GetTokenInformation(token, windows.TokenOwner, nil, 0, &size)
	if size == 0 {
		return nil, err
	}
	buf := make([]byte, size)
	if err := windows.GetTokenInformation(token, windows.TokenOwner, &buf[0], size, &size); err != nil {
		return nil, err
	}
	sid := *(**windows.SID)(unsafe.Pointer(&buf[0]))
	return sid.Copy()
}
