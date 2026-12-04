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
	if IsSystemVolume(`Q:\`) {
		t.Fatal(`IsSystemVolume("Q:\\") = true, want false`)
	}
}
