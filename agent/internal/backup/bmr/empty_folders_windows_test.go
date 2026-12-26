package bmr

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/backup"
)

// A junction that stands leads to the empty mount folder of a volume that is
// not mounted.
func TestEmptyFolders_BehindAJunctionOnWindows(t *testing.T) {
	withRecoverHost(t, "windows")
	for _, mounted := range []bool{false, true} {
		root := t.TempDir()
		mnt, cur := mkdir(t, filepath.Join(root, "mnt")), filepath.Join(root, "cur")
		plantJunction(t, root, "cur", mnt)
		orig, folder := volumeRootFn, real(t, mnt)
		volumeRootFn = func(path string) bool { return mounted && path == folder || orig(path) }
		res := recoverLinks(t, false, nil, []backup.SnapshotJunction{{SourcePath: cur, Target: mnt}},
			linkFile{path: filepath.Join(cur, "sub", "a.txt"), content: "a"})
		volumeRootFn = orig
		if mounted {
			wantEmptyNote(t, res)
		} else {
			wantEmptyNote(t, res, mnt)
		}
		wantFile(t, filepath.Join(mnt, "sub", "a.txt"), "a")
	}
}

func TestIsVolumeRootOnWindows(t *testing.T) {
	// Not t.TempDir: its cleanup removes everything below, and the system
	// volume is mounted there.
	dir, err := os.MkdirTemp("", "volume-root")
	check(t, err)
	t.Cleanup(func() { _ = os.Remove(dir) }) // Only the empty folder.
	dir = real(t, dir)
	drive := filepath.VolumeName(dir) + `\`
	for path, want := range map[string]bool{drive: true, `\\?\` + drive: true, dir: false, `\\?\` + dir: false, filepath.Join(dir, "missing"): false} {
		if got := isVolumeRoot(path); got != want {
			t.Errorf("isVolumeRoot(%s) = %v, want %v", path, got, want)
		}
	}

	at, err := windows.UTF16PtrFromString(dir + `\`)
	check(t, err)
	from, err := windows.UTF16PtrFromString(drive)
	check(t, err)
	volume := make([]uint16, windows.MAX_PATH)
	if err := windows.GetVolumeNameForVolumeMountPoint(from, &volume[0], uint32(len(volume))); err != nil {
		t.Skipf("no name of the volume: %v", err)
	}
	if err := windows.SetVolumeMountPoint(at, &volume[0]); err != nil {
		t.Skipf("cannot mount a volume in a folder: %v", err)
	}
	mounted, below := isVolumeRoot(dir), isVolumeRoot(filepath.Join(dir, "Windows"))
	check(t, windows.DeleteVolumeMountPoint(at))
	if !mounted || below || isVolumeRoot(dir) {
		t.Fatalf("mounted = %v, below it = %v, unmounted = %v", mounted, below, isVolumeRoot(dir))
	}
}
