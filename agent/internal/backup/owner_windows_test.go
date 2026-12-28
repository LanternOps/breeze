//go:build windows

package backup

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestVerifyScratchLegacyOtherOwner(t *testing.T) {
	defer enableRestoreSDPrivileges()()
	dir := t.TempDir()
	other, err := windows.CreateWellKnownSid(windows.WinNetworkServiceSid)
	if err != nil {
		t.Fatal(err)
	}
	own := filepath.Join(dir, "verify-file-1")
	foreign := filepath.Join(dir, "verify-file-2")
	old := time.Now().Add(-25 * time.Hour)
	for _, path := range []string{own, foreign} {
		if err := os.WriteFile(path, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}
	if err := windows.SetNamedSecurityInfo(foreign, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, other, nil, nil, nil); err != nil {
		t.Skipf("cannot assign another owner: %v", err)
	}
	sweepLegacyVerifyFiles(dir)
	if _, err := os.Stat(own); !os.IsNotExist(err) {
		t.Errorf("own stale file retained: %v", err)
	}
	if _, err := os.Stat(foreign); err != nil {
		t.Errorf("other owner's file: %v", err)
	}
}
