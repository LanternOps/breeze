//go:build windows

package security

import (
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestFilePlaceRestoreRefusesAJunction(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	file := placeFile(t, filepath.Join(root, "Downloads", "tool.exe"), "mine", 0o644)
	dest := quarantined(t, file)
	folder := filepath.Dir(file)
	if err := os.Remove(folder); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", folder, other).CombinedOutput(); err != nil {
		t.Skipf("no junction can be made here: %v (%s)", err, out)
	}
	defer func() { _ = os.Remove(folder) }()
	refusedRestore(t, dest, file, "is a link to another place")
	if entries, err := os.ReadDir(other); err != nil || len(entries) != 0 {
		t.Fatalf("the other folder holds %v (%v)", entries, err)
	}
	stillQuarantined(t, dest)
}

// makeCloudFolder marks an empty folder as a reparse point that is not a link,
// as a cloud service marks its folders. The tag is one that belongs to nobody.
func makeCloudFolder(t *testing.T, folder string) {
	t.Helper()
	name, err := windows.UTF16PtrFromString(folder)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(name, windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = windows.CloseHandle(h) }()
	// REPARSE_GUID_DATA_BUFFER: tag, data length, reserved, GUID, data.
	const tag = 0x00000B7E
	buf := make([]byte, 24+4)
	binary.LittleEndian.PutUint32(buf, tag)
	binary.LittleEndian.PutUint16(buf[4:], 4)
	copy(buf[8:], "breeze-test-guid")
	var returned uint32
	if err := windows.DeviceIoControl(h, windows.FSCTL_SET_REPARSE_POINT, &buf[0], uint32(len(buf)), nil, 0, &returned, nil); err != nil {
		t.Fatalf("mark %s: %v", folder, err)
	}
	t.Cleanup(func() { _ = os.Remove(folder) })
}

// The place of a restored file is on this volume, not with a cloud service.
func TestFilePlaceRestoreRefusesTheFolderOfACloudService(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "OneDrive", "tool.exe"), "mine", 0o644)
	dest := quarantined(t, file)
	makeCloudFolder(t, filepath.Dir(file))
	refusedRestore(t, dest, file, "is a link to another place")
	stillQuarantined(t, dest)
}
