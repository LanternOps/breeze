package agentapp

import (
	"os"
	"strings"
	"testing"
)

func TestParseUnitVersion(t *testing.T) {
	cases := []struct {
		name    string
		input   string
		wantVer int
		wantOK  bool
	}{
		{"present", "[Service]\n# breeze-unit-version: 2\nType=simple\n", 2, true},
		{"present higher", "# breeze-unit-version: 7\n", 7, true},
		{"missing", "[Service]\nType=simple\n", 0, false},
		{"garbage value", "# breeze-unit-version: abc\n", 0, false},
		{"empty", "", 0, false},
		// CRLF must stay tolerated: a unit copied through Windows-touched tooling
		// must NOT read as version-less (which would trigger needless reconcile loops).
		{"crlf tolerated", "# breeze-unit-version: 2\r\n", 2, true},
		// Overflow and non-numeric both fail to (0,false) => unitNeedsReconcile true (fail safe).
		{"overflow not ok", "# breeze-unit-version: 99999999999999999999\n", 0, false},
		{"negative parses", "# breeze-unit-version: -1\n", -1, true},
		// First marker wins, and a garbage first marker short-circuits the scan
		// (a real concern only if a second marker is ever appended).
		{"garbage first marker short-circuits", "# breeze-unit-version: x\n# breeze-unit-version: 3\n", 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ver, ok := parseUnitVersion(tc.input)
			if ver != tc.wantVer || ok != tc.wantOK {
				t.Fatalf("parseUnitVersion(%q) = (%d,%v), want (%d,%v)", tc.input, ver, ok, tc.wantVer, tc.wantOK)
			}
		})
	}
}

func TestUnitNeedsReconcile(t *testing.T) {
	cases := []struct {
		name     string
		existing string
		want     int
		expect   bool
	}{
		{"missing marker -> reconcile", "[Service]\nType=simple\n", 2, true},
		{"older -> reconcile", "# breeze-unit-version: 1\n", 2, true},
		{"equal -> skip", "# breeze-unit-version: 2\n", 2, false},
		{"newer -> skip (no downgrade)", "# breeze-unit-version: 3\n", 2, false},
		{"garbage -> reconcile", "# breeze-unit-version: x\n", 2, true},
		// v3 adds RuntimeDirectory=breeze (#1297): a host still on the v2 unit
		// (which lacks RuntimeDirectory) must reconcile up to v3 so /run/breeze
		// is recreated at boot independent of the tmpfiles.d snippet.
		{"v2 on disk -> reconcile to v3", "# breeze-unit-version: 2\n", 3, true},
		{"v3 on disk -> skip", "# breeze-unit-version: 3\n", 3, false},
		// v4 adds RuntimeDirectoryPreserve=yes (#1297 follow-up): a host on the
		// v3 unit (which lacks it) must reconcile up to v4 so an agent restart
		// no longer removes /run/breeze out from under the hardened watchdog.
		{"v3 on disk -> reconcile to v4", "# breeze-unit-version: 3\n", 4, true},
		{"v4 on disk -> skip", "# breeze-unit-version: 4\n", 4, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := unitNeedsReconcile(tc.existing, tc.want); got != tc.expect {
				t.Fatalf("unitNeedsReconcile(%q,%d) = %v, want %v", tc.existing, tc.want, got, tc.expect)
			}
		})
	}
}

func TestReconcileTransientArgs(t *testing.T) {
	args := reconcileTransientArgs(4242, "/usr/local/bin/breeze-agent")
	joined := strings.Join(args, " ")

	if !strings.Contains(joined, "--collect") {
		t.Error("must pass --collect so a failed transient unit doesn't block a later retry")
	}
	for _, a := range args {
		if a == "--scope" || strings.HasPrefix(a, "--scope=") {
			t.Error("must NOT use --scope: a scope child inherits the sandbox and defeats the escape")
		}
	}
	if !strings.Contains(joined, "--unit=breeze-unit-reconcile-4242") {
		t.Errorf("transient unit name must be PID-suffixed; got %q", joined)
	}
	// The trailing argv must invoke the hidden subcommand on the given binary.
	if len(args) < 3 {
		t.Fatalf("argv too short: %v", args)
	}
	tail := args[len(args)-3:]
	if tail[0] != "/usr/local/bin/breeze-agent" || tail[1] != "service" || tail[2] != "reconcile-unit" {
		t.Errorf("must invoke `<bin> service reconcile-unit`; got trailing %v", tail)
	}
}

func TestStaticUnitMatchesEmbedded(t *testing.T) {
	// Test runs with cwd = package dir (agent/cmd/breeze-agent).
	data, err := os.ReadFile("../../service/systemd/breeze-agent.service")
	if err != nil {
		t.Fatalf("read static unit: %v", err)
	}
	if string(data) != linuxUnit {
		got, want := string(data), linuxUnit
		i := 0
		for i < len(got) && i < len(want) && got[i] == want[i] {
			i++
		}
		t.Fatalf("static breeze-agent.service is not byte-identical to embedded linuxUnit "+
			"(first divergence at byte %d: file has %q, const has %q). "+
			"Keep them in sync (the auto-heal writes the embedded copy).",
			i, snippetAt(got, i), snippetAt(want, i))
	}
}

func TestUnitIsNotReHardened(t *testing.T) {
	forbidden := []string{
		// Directive-NAME prefixes, not specific values: ProtectSystem=full,
		// ProtectHome=tmpfs, PrivateTmp=yes etc. break children just the same.
		"ProtectSystem=",
		"ProtectHome=",
		"PrivateTmp=",
		"PrivateDevices=",
		"CapabilityBoundingSet",
		"AmbientCapabilities",
		// Other sandbox directives that are equally inherited by the terminal/
		// script child processes and would re-break admin tasks (read-only FS,
		// blocked syscalls/namespaces, no device nodes, etc.).
		"ReadOnlyPaths=",
		"ReadWritePaths=",
		"InaccessiblePaths=",
		"SystemCallFilter=",
		"RestrictAddressFamilies=",
		"RestrictNamespaces=",
		"ProtectKernelModules=",
		"ProtectKernelTunables=",
		"MemoryDenyWriteExecute=",
		// NoNewPrivileges=false is harmless (and was the old explicit value);
		// only forbid turning it ON, which breaks sudo/su in the terminal.
		"NoNewPrivileges=true",
		"NoNewPrivileges=yes",
	}
	for _, f := range forbidden {
		if strings.Contains(linuxUnit, f) {
			t.Errorf("linuxUnit re-introduced a sandbox directive that breaks the remote "+
				"terminal/scripts: %q (see the spec — do not re-add)", f)
		}
	}
	if _, ok := parseUnitVersion(linuxUnit); !ok {
		t.Errorf("linuxUnit is missing its %q marker", unitVersionPrefix)
	}
	if v, _ := parseUnitVersion(linuxUnit); v != currentUnitVersion {
		t.Errorf("linuxUnit marker version != currentUnitVersion (%d)", currentUnitVersion)
	}
}

// TestUnitDeclaresRuntimeDirectory guards the #1297 fix: the agent unit must
// declare RuntimeDirectory=breeze so systemd recreates /run/breeze before every
// ExecStart. /run is tmpfs and wiped on reboot; without this a host whose
// tmpfiles.d snippet is missing wedges at 226/NAMESPACE on the next reboot
// (regression of #502). RuntimeDirectory is not a sandbox directive, so it does
// not conflict with TestUnitIsNotReHardened.
func TestUnitDeclaresRuntimeDirectory(t *testing.T) {
	if !strings.Contains(linuxUnit, "RuntimeDirectory=breeze") {
		t.Error("linuxUnit must declare RuntimeDirectory=breeze so systemd recreates " +
			"/run/breeze at boot independent of the tmpfiles.d snippet (#1297)")
	}
	if !strings.Contains(linuxUnit, "RuntimeDirectoryMode=0770") {
		t.Error("linuxUnit must declare RuntimeDirectoryMode=0770 so the breeze group " +
			"can traverse /run/breeze to the IPC socket")
	}
}

// TestUnitDeclaresRuntimeDirectoryPreserve guards the #1297 follow-up: on a
// partially-upgraded host the still-hardened breeze-watchdog binds /run/breeze
// via ReadWritePaths, so an agent restart must NOT remove the directory out
// from under it. RuntimeDirectoryPreserve defaults to 'no' (remove on stop), so
// the directive must be set explicitly.
func TestUnitDeclaresRuntimeDirectoryPreserve(t *testing.T) {
	if !strings.Contains(linuxUnit, "RuntimeDirectoryPreserve=yes") {
		t.Error("linuxUnit must declare RuntimeDirectoryPreserve=yes so an agent restart " +
			"does not remove /run/breeze out from under a still-hardened watchdog (#1297)")
	}
}

// TestUnitDoesNotClaimRuntimeChown guards against the false comment that was
// corrected: the agent does NOT re-chown /run/breeze to root:breeze at runtime
// (broker_unix.go setupSocket relaxes it to 0755, never chowns). If a future
// edit re-introduces that claim without the implementation, this catches it.
func TestUnitDoesNotClaimRuntimeChown(t *testing.T) {
	if strings.Contains(linuxUnit, "re-chowns it to root:breeze") {
		t.Error("linuxUnit comment claims the agent re-chowns /run/breeze to root:breeze at " +
			"runtime, but setupSocket only chmods it to 0755 — the comment is false (#1297)")
	}
}

// snippetAt returns a short window of s around byte offset i for error messages.
func snippetAt(s string, i int) string {
	end := i + 20
	if end > len(s) {
		end = len(s)
	}
	return s[i:end]
}

// The agent reads systemd-logind at start to decide who may reach its IPC
// socket, so the unit starts it after logind (ordering only: a host without
// logind still starts the agent).
func TestUnitStartsAfterLogind(t *testing.T) {
	for line := range strings.SplitSeq(linuxUnit, "\n") {
		if strings.HasPrefix(line, "After=") && strings.Contains(" "+strings.TrimPrefix(line, "After=")+" ", " systemd-logind.service ") {
			return
		}
	}
	t.Fatal("the unit has no After= ordering on systemd-logind.service")
}

func TestUnitDoesNotRequireLogind(t *testing.T) {
	for line := range strings.SplitSeq(linuxUnit, "\n") {
		if (strings.HasPrefix(line, "Requires=") || strings.HasPrefix(line, "BindsTo=")) && strings.Contains(line, "systemd-logind") {
			t.Fatalf("%q would stop the agent on a host without logind", line)
		}
	}
}
