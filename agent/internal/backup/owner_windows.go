//go:build windows

package backup

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// fileOwner is a no-op on Windows: SnapshotFile.Owner stays nil there.
func fileOwner(_ os.FileInfo) *FileOwner { return nil }

// linkPathReader records nothing on Windows, as fileOwner does.
type linkPathReader struct{}

func (*linkPathReader) users(_ string, _ os.FileInfo, _ string) *PathUsers { return nil }

// restoreCanApplyOwnership is always false on Windows (no Unix chown).
func restoreCanApplyOwnership() bool { return false }

func applyOwner(_ string, _ *FileOwner) error { return nil }

func ownedVerifyTemp(f *os.File, _ os.FileInfo) bool {
	h := windows.Handle(f.Fd())
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &info) != nil || info.NumberOfLinks != 1 {
		return false
	}
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return false
	}
	token := windows.GetCurrentProcessToken()
	user, err := token.GetTokenUser()
	if err != nil {
		return false
	}
	if owner.Equals(user.User.Sid) ||
		user.User.Sid.IsWellKnown(windows.WinLocalSystemSid) && owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
		return true
	}

	// TOKEN_OWNER contains a pointer to a SID in the same buffer.
	var size uint32
	if windows.GetTokenInformation(token, windows.TokenOwner, nil, 0, &size) != windows.ERROR_INSUFFICIENT_BUFFER || size < uint32(unsafe.Sizeof(uintptr(0))) {
		return false
	}
	buf := make([]byte, size)
	if windows.GetTokenInformation(token, windows.TokenOwner, &buf[0], size, &size) != nil {
		return false
	}
	defaultOwner := *(**windows.SID)(unsafe.Pointer(&buf[0]))
	return defaultOwner != nil && owner.Equals(defaultOwner)
}
