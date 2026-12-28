//go:build linux

package tools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSystemdUnitName(t *testing.T) {
	tests := []struct {
		input string
		want  string
	}{
		{"nginx", "nginx.service"},
		{"nginx.service", "nginx.service"},
		{"backup.timer", "backup.timer"},
		{"docker.socket", "docker.socket"},
		{"home.mount", "home.mount"},
		{"multi-user.target", "multi-user.target"},
		{"cups.path", "cups.path"},
		{"user.slice", "user.slice"},
		{"session-1.scope", "session-1.scope"},
		{"dev-sda1.device", "dev-sda1.device"},
		{"swapfile.swap", "swapfile.swap"},
		{"proc-sys-fs-binfmt_misc.automount", "proc-sys-fs-binfmt_misc.automount"},
		{"getty@tty1.service", "getty@tty1.service"},
		{"foo.bar", "foo.bar.service"},
		{"com.breeze.agent", "com.breeze.agent.service"},
		{"systemd-fsck@dev-sda1", "systemd-fsck@dev-sda1.service"},
	}
	for _, tt := range tests {
		if got := systemdUnitName(tt.input); got != tt.want {
			t.Errorf("systemdUnitName(%q) = %q, want %q", tt.input, got, tt.want)
		}
	}
}

func TestListedServiceName(t *testing.T) {
	tests := []struct {
		unit string
		want string
	}{
		{"nginx.service", "nginx"},
		{"getty@tty1.service", "getty@tty1"},
		{"snap.lxd.daemon.service", "snap.lxd.daemon"},
		{"snap.foo.timer.service", "snap.foo.timer.service"},
		{"foo.socket.service", "foo.socket.service"},
	}
	for _, tt := range tests {
		got := listedServiceName(tt.unit)
		if got != tt.want {
			t.Errorf("listedServiceName(%q) = %q, want %q", tt.unit, got, tt.want)
		}
		if systemdUnitName(got) != tt.unit {
			t.Errorf("listed name %q maps back to %q, want %q", got, systemdUnitName(got), tt.unit)
		}
	}
}

// fakeSystemctl puts a systemctl first on PATH that appends each call's
// arguments to a file, one line per call, and returns that file's path.
func fakeSystemctl(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	calls := filepath.Join(dir, "systemctl-calls")
	fake := "#!/bin/sh\necho \"$@\" >> '" + calls + "'\n"
	if err := os.WriteFile(filepath.Join(dir, "systemctl"), []byte(fake), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return calls
}

func TestListServicesUsesListedServiceName(t *testing.T) {
	dir := t.TempDir()
	fake := "#!/bin/sh\n[ \"$1\" = list-units ] && printf 'nginx.service loaded active running Nginx\\nsnap.foo.timer.service loaded active running Foo\\n'\n"
	if err := os.WriteFile(filepath.Join(dir, "systemctl"), []byte(fake), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))

	services, err := listServicesOS("", "")
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, s := range services {
		got = append(got, s.Name)
	}
	if want := []string{"nginx", "snap.foo.timer.service"}; strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("listed names = %v, want %v", got, want)
	}
}

func TestServiceActionsRefuseSystemStateUnits(t *testing.T) {
	marker := fakeSystemctl(t)

	actions := []struct {
		name string
		run  func(map[string]any) CommandResult
	}{
		{"start", StartService},
		{"stop", StopService},
		{"restart", RestartService},
	}

	refused := []string{
		"system.slice", "user-1000.slice", "session-3.scope",
		"sysinit.target", "reboot.target", "home.mount", "swapfile.swap",
		"dev-sda.device", "proc-sys-fs-binfmt_misc.automount",
	}
	for _, name := range refused {
		for _, a := range actions {
			result := a.run(map[string]any{"name": name})
			if result.Status != "failed" || !strings.Contains(result.Error, "units cannot be started, stopped or restarted here") {
				t.Errorf("%s %q = status %q error %q, want the refusal", a.name, name, result.Status, result.Error)
			}
		}
	}

	// systemctl expands these to every matching loaded unit, the agent included.
	for _, name := range []string{"*", "*.service", "*.socket", "breeze-agen?.service", "ngin[x]"} {
		for _, a := range actions {
			result := a.run(map[string]any{"name": name})
			if result.Status != "failed" || !strings.Contains(result.Error, "wildcard") {
				t.Errorf("%s %q = status %q error %q, want the wildcard refusal", a.name, name, result.Status, result.Error)
			}
		}
	}

	var want strings.Builder
	managed := []struct{ name, unit string }{
		{"backup.timer", "backup.timer"},
		{"docker.socket", "docker.socket"},
		{"foo.path", "foo.path"},
		{"nginx", "nginx.service"},
	}
	for _, m := range managed {
		for _, a := range actions {
			if result := a.run(map[string]any{"name": m.name}); result.Status != "completed" {
				t.Errorf("%s %q = status %q error %q, want completed", a.name, m.name, result.Status, result.Error)
			}
			want.WriteString(a.name + " -- " + m.unit + "\n")
		}
	}

	got, _ := os.ReadFile(marker)
	if string(got) != want.String() {
		t.Errorf("systemctl calls:\n%s\nwant only the managed units:\n%s", got, want.String())
	}
}

func TestSystemctlCallsEndOptionsBeforeUnitName(t *testing.T) {
	calls := fakeSystemctl(t)

	var want strings.Builder
	for _, name := range []string{"--now", "-H"} {
		unit := name + ".service"
		StartService(map[string]any{"name": name})
		StopService(map[string]any{"name": name})
		RestartService(map[string]any{"name": name})
		if _, err := getServiceOS(name); err != nil {
			t.Errorf("getServiceOS(%q): %v", name, err)
		}
		want.WriteString("start -- " + unit + "\n" +
			"stop -- " + unit + "\n" +
			"restart -- " + unit + "\n" +
			"show --property=LoadState,ActiveState,SubState,Description,ExecStart -- " + unit + "\n" +
			"is-enabled -- " + unit + "\n")
	}

	got, _ := os.ReadFile(calls)
	if string(got) != want.String() {
		t.Errorf("systemctl calls:\n%s\nwant:\n%s", got, want.String())
	}
}
