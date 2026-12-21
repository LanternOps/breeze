//go:build linux

package agentapp

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/service"
)

// #13075: nothing installed or enabled the user helper unit, and the one path
// that wrote it targeted /usr/lib, which image-based distros mount read-only.
func TestEnsureLinuxUserHelperUnitInstallsAndEnables(t *testing.T) {
	root := t.TempDir()
	wrote, err := ensureLinuxUserHelperUnit(root)
	if err != nil || !wrote {
		t.Fatalf("wrote=%v err=%v", wrote, err)
	}
	if got, _ := os.ReadFile(filepath.Join(root, linuxUserUnitDst)); !bytes.Equal(got, service.LinuxUserHelperUnit) {
		t.Fatalf("unit = %q", got)
	}
	wants := filepath.Join(root, linuxUserUnitWants)
	if target, err := os.Readlink(wants); err != nil || target != "../breeze-agent-user.service" {
		t.Fatalf("wants symlink = %q, %v", target, err)
	}
	if _, err := os.Stat(wants); err != nil {
		t.Fatalf("wants symlink does not resolve: %v", err)
	}

	// Steady state, and an admin's disable, are left alone.
	if err := os.Remove(wants); err != nil {
		t.Fatal(err)
	}
	if wrote, err := ensureLinuxUserHelperUnit(root); err != nil || wrote {
		t.Fatalf("second run wrote=%v err=%v", wrote, err)
	}
	if _, err := os.Lstat(wants); !os.IsNotExist(err) {
		t.Fatalf("disabled unit was re-enabled: %v", err)
	}

	// A stale unit is replaced, and the admin's disable still holds.
	if err := os.WriteFile(filepath.Join(root, linuxUserUnitDst), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if wrote, err := ensureLinuxUserHelperUnit(root); err != nil || !wrote {
		t.Fatalf("stale run wrote=%v err=%v", wrote, err)
	}
	if got, _ := os.ReadFile(filepath.Join(root, linuxUserUnitDst)); !bytes.Equal(got, service.LinuxUserHelperUnit) {
		t.Fatalf("stale unit not replaced: %q", got)
	}
	if _, err := os.Lstat(wants); !os.IsNotExist(err) {
		t.Fatalf("stale unit update re-enabled a disabled unit: %v", err)
	}
}

func TestEnsureLinuxUserHelperUnitDefersToXDGAutostart(t *testing.T) {
	root := t.TempDir()
	xdg := filepath.Join(root, linuxUserXDGAutostart)
	if err := os.MkdirAll(filepath.Dir(xdg), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(xdg, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if wrote, err := ensureLinuxUserHelperUnit(root); err != nil || wrote {
		t.Fatalf("wrote=%v err=%v", wrote, err)
	}
	if _, err := os.Stat(filepath.Join(root, linuxUserUnitDst)); !os.IsNotExist(err) {
		t.Fatalf("unit written despite XDG autostart: %v", err)
	}
}

// Each of these makes a user manager run the helper in its own user namespace,
// where the root broker reads as uid 65534 and the helper refuses it.
func TestLinuxUserHelperUnitHasNoNamespaceSandbox(t *testing.T) {
	for _, line := range strings.Split(string(service.LinuxUserHelperUnit), "\n") {
		for _, f := range []string{"ProtectSystem=", "ProtectHome=", "Private", "ReadOnlyPaths=", "ReadWritePaths=", "InaccessiblePaths="} {
			if strings.HasPrefix(strings.TrimSpace(line), f) {
				t.Errorf("user helper unit sandboxes the helper: %q", line)
			}
		}
	}
}
