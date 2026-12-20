//go:build windows

package backup

import (
	"os"

	"golang.org/x/sys/windows"
)

// fileOwner is a no-op on Windows: SnapshotFile.Owner stays nil there.
func fileOwner(_ os.FileInfo) *FileOwner { return nil }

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
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	return err == nil && (owner.Equals(user.User.Sid) ||
		user.User.Sid.IsWellKnown(windows.WinLocalSystemSid) && owner.IsWellKnown(windows.WinBuiltinAdministratorsSid))
}
