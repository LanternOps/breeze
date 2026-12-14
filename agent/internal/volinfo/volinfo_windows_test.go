//go:build windows

package volinfo

import (
	"os"
	"strings"
	"testing"
)

func TestVolumeRoot_MissingSubdirOfTempResolvesToItsDrive(t *testing.T) {
	want, err := VolumeRoot(os.TempDir())
	if err != nil {
		t.Fatalf("VolumeRoot(temp): %v", err)
	}
	got, err := VolumeRoot(os.TempDir() + `\breeze-missing\x`)
	if err != nil {
		t.Fatalf("VolumeRoot(missing): %v", err)
	}
	if got != want || !strings.HasSuffix(got, `\`) {
		t.Fatalf("VolumeRoot(missing) = %q, want %q ending in a backslash", got, want)
	}
}

func TestIsSystemVolume_SystemDriveTrueOtherFalse(t *testing.T) {
	windir := os.Getenv("WINDIR")
	if windir == "" {
		windir = `C:\Windows`
	}
	root, err := VolumeRoot(windir)
	if err != nil {
		t.Fatalf("VolumeRoot(%s): %v", windir, err)
	}
	if !IsSystemVolume(root) {
		t.Fatalf("IsSystemVolume(%q) = false, want true", root)
	}
	if len(root) == 3 && !IsSystemVolume(strings.ToUpper(root[:2])) {
		t.Fatalf("IsSystemVolume(%q) = false, want true for the bare system drive", root[:2])
	}
	if IsSystemVolume(`Q:\`) {
		t.Fatal(`IsSystemVolume("Q:\\") = true, want false`)
	}
}

func systemRoot(t *testing.T) string {
	t.Helper()
	windir := os.Getenv("WINDIR")
	if windir == "" {
		windir = `C:\Windows`
	}
	root, err := VolumeRoot(windir)
	if err != nil {
		t.Fatalf("VolumeRoot(%s): %v", windir, err)
	}
	return root
}

func TestIsFixedDrive_SystemDriveIsFixed(t *testing.T) {
	root := systemRoot(t)
	if !IsFixedDrive(root) {
		t.Fatalf("IsFixedDrive(%q) = false, want true", root)
	}
	if !IsFixedDrive(strings.TrimSuffix(root, `\`)) {
		t.Fatalf("IsFixedDrive(%q) = false, want true for the bare drive", strings.TrimSuffix(root, `\`))
	}
}

func TestFixedMounts_IncludesTheSystemDrive(t *testing.T) {
	root := systemRoot(t)
	mounts, err := FixedMounts()
	if err != nil {
		t.Fatalf("FixedMounts: %v", err)
	}
	for _, m := range mounts {
		if strings.EqualFold(strings.TrimSuffix(m, `\`), strings.TrimSuffix(root, `\`)) {
			return
		}
	}
	t.Fatalf("FixedMounts = %v, want it to include the system drive %q", mounts, root)
}
