package agentapp

import (
	"strings"
	"testing"
)

func TestIsSupportInvocation(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want bool
	}{
		{"downloaded name, double-clicked", []string{`C:\Users\me\Downloads\breeze-support-234567892-rmm.example.com.exe`}, true},
		{"downloaded name, browser duplicate", []string{`C:\Users\me\Downloads\breeze-support-234567892-rmm.example.com (1).exe`}, true},
		{"downloaded name, upper case", []string{`C:\Users\me\Downloads\BREEZE-SUPPORT-234567892-rmm.example.com.exe`}, true},
		{"downloaded name with flags", []string{`breeze-support-234567892-rmm.example.com.exe`, "--code", "234567892"}, true},
		{"explicit support subcommand", []string{`C:\tools\breeze-agent.exe`, "support", "--code", "234567892"}, true},
		{"renamed, no subcommand", []string{`C:\Users\me\Downloads\support.exe`}, false},
		{"agent name, no subcommand", []string{`C:\Program Files\Breeze\breeze-agent.exe`}, false},
		{"agent name, run", []string{`breeze-agent.exe`, "run"}, false},
		{"agent name, service install", []string{`breeze-agent.exe`, "service", "install"}, false},
		{"desktop helper name", []string{`breeze-desktop-helper`, "--context", "user_session"}, false},
		{"support only as a later argument", []string{`breeze-agent.exe`, "enroll", "support"}, false},
		{"flag before support", []string{`breeze-agent.exe`, "--config", "x.yaml", "support"}, false},
		{"empty argv", nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isSupportInvocation(tc.args); got != tc.want {
				t.Fatalf("isSupportInvocation(%q) = %v, want %v", tc.args, got, tc.want)
			}
		})
	}
}

func TestQuickSupportOnlyRefusal(t *testing.T) {
	agentRun := []string{`breeze-agent.exe`, "run"}
	support := []string{`breeze-support-234567892-rmm.example.com.exe`}

	if msg := quickSupportOnlyRefusal(false, agentRun); msg != "" {
		t.Fatalf("a normal build must never refuse, got %q", msg)
	}
	if msg := quickSupportOnlyRefusal(false, support); msg != "" {
		t.Fatalf("a normal build must never refuse, got %q", msg)
	}
	if msg := quickSupportOnlyRefusal(true, support); msg != "" {
		t.Fatalf("the Quick Support build must run a support invocation, got refusal %q", msg)
	}

	msg := quickSupportOnlyRefusal(true, agentRun)
	if msg == "" {
		t.Fatal("the Quick Support build must refuse a non-support invocation")
	}
	for _, want := range []string{"Quick Support", "support"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("refusal %q does not mention %q", msg, want)
		}
	}
}

// TestQuickSupportOnlyBuildFlag pins the flag to the build tag: a normal
// `go test` (no tags) must see a normal build. The quicksupport-tagged
// counterpart is quicksupport_tag_on_test.go.
func TestQuickSupportOnlyBuildFlagMatchesTag(t *testing.T) {
	if quickSupportOnlyBuild != quickSupportTagForTest {
		t.Fatalf("quickSupportOnlyBuild = %v, but this test binary was built with quicksupport=%v", quickSupportOnlyBuild, quickSupportTagForTest)
	}
}
