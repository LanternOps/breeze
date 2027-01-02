package macperm

import (
	"reflect"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

func TestMissing(t *testing.T) {
	for _, tc := range []struct {
		name string
		st   ipc.TCCStatus
		want []string
	}{
		{"nothing granted: every permission, Full Disk Access first", ipc.TCCStatus{ScreenRecordingState: "denied"}, []string{FullDiskAccess, ScreenRecording, Accessibility}},
		{"Full Disk Access granted: the other two are still missing", ipc.TCCStatus{FullDiskAccess: true, ScreenRecordingState: "denied"}, []string{ScreenRecording, Accessibility}},
		{"all granted", ipc.TCCStatus{FullDiskAccess: true, ScreenRecording: true, Accessibility: true, ScreenRecordingState: "granted"}, nil},
		{"unverified Screen Recording is not a denial", ipc.TCCStatus{FullDiskAccess: true, Accessibility: true, ScreenRecording: false, ScreenRecordingState: "unknown"}, nil},
		{"an older helper reports no state: the bool decides", ipc.TCCStatus{FullDiskAccess: true, Accessibility: true}, []string{ScreenRecording}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := Missing(tc.st); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("Missing = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestProgramsNamesWhoNeedsEachPermission(t *testing.T) {
	for name, want := range map[string][]string{
		FullDiskAccess:  {"breeze-desktop-helper", "breeze-agent"},
		ScreenRecording: {"breeze-desktop-helper"},
		Accessibility:   {"breeze-desktop-helper"},
		"Camera":        nil,
	} {
		if got := Programs(name); !reflect.DeepEqual(got, want) {
			t.Errorf("Programs(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestMessagesListEveryMissingPermissionWithItsPrograms(t *testing.T) {
	for name, text := range map[string]func([]string) string{"dialog": DialogBody, "reminder": ReminderBody} {
		all := text([]string{FullDiskAccess, ScreenRecording, Accessibility})
		for _, want := range []string{
			"Full Disk Access: breeze-desktop-helper, breeze-agent",
			"Screen Recording: breeze-desktop-helper",
			"Accessibility: breeze-desktop-helper",
			"System Settings > Privacy & Security",
		} {
			if !strings.Contains(all, want) {
				t.Errorf("%s = %q, missing %q", name, all, want)
			}
		}
		if strings.Contains(all, "macOS will") || strings.Contains(all, "prompt") {
			t.Errorf("%s = %q: must not claim macOS asks for the rest", name, all)
		}
		one := text([]string{Accessibility})
		if strings.Contains(one, FullDiskAccess) || strings.Contains(one, ScreenRecording) || strings.Contains(one, "breeze-agent") {
			t.Errorf("%s for Accessibility alone = %q", name, one)
		}
	}
}

func TestWithoutMacOSDialogsKeepsOnlyFullDiskAccess(t *testing.T) {
	if got := WithoutMacOSDialogs([]string{FullDiskAccess, ScreenRecording, Accessibility}); !reflect.DeepEqual(got, []string{FullDiskAccess}) {
		t.Fatalf("got %v", got)
	}
	if got := WithoutMacOSDialogs([]string{ScreenRecording, Accessibility}); len(got) != 0 {
		t.Fatalf("got %v, want none", got)
	}
}

func TestCombineFullDiskAccess(t *testing.T) {
	for _, tc := range []struct {
		name          string
		major         int
		known         bool
		helper, agent bool
		want          bool
	}{
		{"13+: both", 13, true, true, true, true},
		{"15: only the agent", 15, true, false, true, false},
		{"15: only the helper", 15, true, true, false, false},
		{"26: neither", 26, true, false, false, false},
		{"12: the agent's check, the helper's probe always fails there", 12, true, false, true, true},
		{"12: the agent lacks it", 12, true, true, false, false},
		{"version unknown: nothing is claimed that one side lacks", 0, false, false, true, false},
		{"version unknown: both", 0, false, true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := CombineFullDiskAccess(tc.major, tc.known, tc.helper, tc.agent); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}
