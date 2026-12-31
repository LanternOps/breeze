//go:build windows

package tools

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestFolderPlainRefusesAJunctionOnTheWay(t *testing.T) {
	linkInTheWay(t, func(t *testing.T, at, target string) { junctionOrSkip(t, at, target) })
}

func TestFolderPlainAcceptsTheShortNameOfAFolder(t *testing.T) {
	// The temp folder of the CI runner is named with a short name (RUNNER~1).
	file := plainWrite(t, t.TempDir()+`\docs\tool.bin`, "text")
	folder, err := OpenPlainFolder("restore", file, PlainFolderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	folder.Close()
	if _, err := os.Stat(file); err != nil {
		t.Fatal(err)
	}
}

// A volume that is mounted in a folder is refused like any other link, with a
// reason of its own. Mounting needs Administrator, so CI does not count this
// test by name; the system volume is mounted a second time in a temporary
// folder and unmounted afterwards.
func TestMountedVolumeIsRefusedWithAReasonOfItsOwn(t *testing.T) {
	volume, err := exec.Command("mountvol", os.Getenv("SystemDrive")+`\`, "/L").Output()
	if err != nil {
		t.Skipf("mountvol: %v", err)
	}
	mnt := filepath.Join(t.TempDir(), "mnt")
	if err := os.Mkdir(mnt, 0o700); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("mountvol", mnt, strings.TrimSpace(string(volume))).CombinedOutput(); err != nil {
		t.Skipf("mountvol (needs Administrator): %v %s", err, out)
	}
	t.Cleanup(func() { _ = exec.Command("mountvol", mnt, "/D").Run() })
	for name, opts := range map[string]PlainFolderOptions{"strict": {Create: true}, "cloud": {AllowCloudFolders: true}} {
		_, err = OpenPlainFolder("quarantine", filepath.Join(mnt, "breeze-test", "tool.bin"), opts)
		if err == nil || !strings.Contains(err.Error(), "on a volume that is mounted in the folder "+mnt) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
