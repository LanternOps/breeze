package tools

import (
	"context"
	"slices"
	"strings"
	"testing"
)

// #13263: every apt-get / dpkg mutation the software tools run must be unable
// to stop at a debconf, conffile or needrestart prompt.

func assertAptNoninteractive(t *testing.T, a updateAttempt, target string) {
	t.Helper()
	if !slices.Contains(a.env, "DEBIAN_FRONTEND=noninteractive") {
		t.Errorf("%s %v env %v missing DEBIAN_FRONTEND=noninteractive", a.command, a.args, a.env)
	}
	joined := strings.Join(a.args, " ")
	for _, want := range []string{"-o Dpkg::Options::=--force-confdef", "-o Dpkg::Options::=--force-confold", "-o DPkg::Lock::Timeout="} {
		if !strings.Contains(joined, want) {
			t.Errorf("%s args %v missing %q", a.command, a.args, want)
		}
	}
	if a.args[len(a.args)-1] != target {
		t.Errorf("%s args %v: target %q is not last", a.command, a.args, target)
	}
}

func TestLinuxUpdateAttemptsAptNoninteractive(t *testing.T) {
	for _, tc := range []struct{ version, target string }{{"", "firefox"}, {"131.0", "firefox=131.0"}} {
		attempts := buildLinuxUpdateAttempts("firefox", tc.version)
		seen := 0
		for _, a := range attempts {
			if a.command == "apt-get" {
				seen++
				assertAptNoninteractive(t, a, tc.target)
			} else if a.env != nil {
				t.Errorf("%s attempt got apt env %v", a.command, a.env)
			}
		}
		if seen == 0 {
			t.Fatalf("no apt-get attempt for version %q", tc.version)
		}
	}
}

func TestLinuxUninstallAttemptsAptNoninteractive(t *testing.T) {
	attempts := buildLinuxUninstallAttempts("firefox")
	a, ok := findCommand(attempts, "apt-get")
	if !ok {
		t.Fatalf("no apt-get attempt: %+v", attempts)
	}
	assertAptNoninteractive(t, a, "firefox")
	if !argsContain(a, "remove") || !argsContain(a, "-y") {
		t.Errorf("apt-get uninstall args %v", a.args)
	}
	if d, ok := findCommand(attempts, "dnf"); !ok || d.env != nil {
		t.Errorf("dnf attempt = %+v", d)
	}
}

func TestAttemptCommandAppendsEnv(t *testing.T) {
	cmd := attemptCommand(context.Background(), uninstallAttempt{command: "apt-get", args: []string{"-y", "remove", "x"}, env: []string{"DEBIAN_FRONTEND=noninteractive"}})
	if cmd.Env == nil || cmd.Env[len(cmd.Env)-1] != "DEBIAN_FRONTEND=noninteractive" {
		t.Fatalf("env = %v", cmd.Env)
	}
	if len(cmd.Env) < 2 {
		t.Fatalf("inherited environment dropped: %v", cmd.Env)
	}
	plain := attemptCommand(context.Background(), uninstallAttempt{command: "dnf", args: []string{"remove", "-y", "x"}})
	if plain.Env != nil {
		t.Fatalf("plain attempt env = %v, want inherited (nil)", plain.Env)
	}
	if !slices.Equal(plain.Args[1:], []string{"remove", "-y", "x"}) {
		t.Fatalf("args = %v", plain.Args)
	}
}

func TestDebInstallerNoninteractive(t *testing.T) {
	args := debInstallerArgs("/tmp/pkg.deb")
	want := []string{"--force-confdef", "--force-confold", "-i", "/tmp/pkg.deb"}
	if !slices.Equal(args, want) {
		t.Fatalf("debInstallerArgs = %v, want %v", args, want)
	}
	env := installerEnv("deb", []string{"PATH=/usr/bin"})
	if !slices.Contains(env, "DEBIAN_FRONTEND=noninteractive") || !slices.Contains(env, "PATH=/usr/bin") {
		t.Fatalf("deb env = %v", env)
	}
	if env := installerEnv("msi", []string{"PATH=x"}); slices.Contains(env, "DEBIAN_FRONTEND=noninteractive") {
		t.Fatalf("msi env got apt vars: %v", env)
	}
}

// apt reads a trailing "-" as "remove this package" even inside install, so a
// name like "libc6-" must not reach apt-get through update or uninstall.
func TestLinuxSoftwareRejectsTrailingDashNames(t *testing.T) {
	if err := updateSoftwareLinux("libc6-", ""); err == nil || !strings.Contains(err.Error(), "invalid") {
		t.Errorf("updateSoftwareLinux(libc6-) err = %v, want rejection", err)
	}
	if err := uninstallSoftwareLinux("firefox-"); err == nil || !strings.Contains(err.Error(), "invalid") {
		t.Errorf("uninstallSoftwareLinux(firefox-) err = %v, want rejection", err)
	}
}
