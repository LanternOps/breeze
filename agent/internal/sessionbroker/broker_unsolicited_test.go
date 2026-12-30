package sessionbroker

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
)

func TestShouldForwardUnsolicitedHelperMessage(t *testing.T) {
	t.Parallel()

	session := &Session{AllowedScopes: []string{"tray", "desktop"}}

	tests := []struct {
		msgType string
		want    bool
	}{
		{ipc.TypeTrayAction, true},
		{ipc.TypeSASRequest, true},
		{ipc.TypeDesktopPeerDisconnected, true},
		{ipc.TypeDesktopClipboardSummary, true},
		{ipc.TypeDesktopSessionAudio, true},
		{ipc.TypeNotifyResult, false},
		{ipc.TypeClipboardData, false},
		{ipc.TypeCommandResult, false},
		{backupipc.TypeBackupProgress, false},
	}

	for _, tt := range tests {
		got := shouldForwardUnsolicitedHelperMessage(session, &ipc.Envelope{Type: tt.msgType})
		if got != tt.want {
			t.Fatalf("shouldForwardUnsolicitedHelperMessage(%q) = %v, want %v", tt.msgType, got, tt.want)
		}
	}
}

func TestSanitizeCapabilitiesForSessionScopes(t *testing.T) {
	t.Parallel()

	session := &Session{AllowedScopes: []string{"notify", "clipboard"}}
	caps := sanitizeCapabilitiesForSession(session, &ipc.Capabilities{
		CanNotify:     true,
		CanTray:       true,
		CanCapture:    true,
		CanClipboard:  true,
		DisplayServer: "  " + "wayland" + "  ",
	})

	if !caps.CanNotify {
		t.Fatal("expected notify capability to remain enabled")
	}
	if caps.CanTray {
		t.Fatal("expected tray capability to be stripped without tray scope")
	}
	if caps.CanCapture {
		t.Fatal("expected capture capability to be stripped without desktop scope")
	}
	if !caps.CanClipboard {
		t.Fatal("expected clipboard capability to remain enabled")
	}
	if caps.DisplayServer != "wayland" {
		t.Fatalf("DisplayServer = %q, want %q", caps.DisplayServer, "wayland")
	}
}

func TestSanitizeTCCStatusForSessionScopes(t *testing.T) {
	t.Parallel()

	status := &ipc.TCCStatus{
		ScreenRecording: true,
		Accessibility:   true,
		FullDiskAccess:  true,
		CheckedAt:       time.Now(),
	}

	if got := sanitizeTCCStatusForSession(&Session{AllowedScopes: []string{"notify"}}, status); got != nil {
		t.Fatal("expected non-desktop session TCC status to be rejected")
	}

	got := sanitizeTCCStatusForSession(&Session{AllowedScopes: []string{"desktop"}}, status)
	if got == nil {
		t.Fatal("expected desktop session TCC status to be accepted")
	}
	if got == status {
		t.Fatal("expected sanitized TCC status to be copied, not aliased")
	}
	if !got.ScreenRecording || !got.Accessibility || !got.FullDiskAccess {
		t.Fatalf("unexpected sanitized TCC status: %+v", got)
	}
}

// #8390: the docs point operators at screenRecordingState on the "TCC
// permissions received" line to tell an unverified grant from a known one.
// Not parallel: captureLogs swaps the global logger.
func TestDispatchTCCStatusLogsScreenRecordingState(t *testing.T) {
	logs := captureLogs(t)
	payload, err := json.Marshal(ipc.TCCStatus{
		ScreenRecording:      true,
		ScreenRecordingState: "unknown",
		CheckedAt:            time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	s := &Session{UID: 501, SessionID: "tcc-log", AllowedScopes: []string{"desktop"}}
	(&Broker{}).dispatchHelperMessage(s, &ipc.Envelope{Type: ipc.TypeTCCStatus, Payload: payload})

	out := logs.String()
	if !strings.Contains(out, "TCC permissions received") {
		t.Fatalf("TCC status not logged; logs:\n%s", out)
	}
	if !strings.Contains(out, "screenRecordingState=unknown") {
		t.Fatalf("TCC log line lacks screenRecordingState; logs:\n%s", out)
	}
}

// #10300: the helper's denial verdict reaches the agent log and the session's
// stored status, so a #5953-class report is one "TCC permissions received"
// line. A helper older than #10300 sends no verdict and none is invented.
// Not parallel: captureLogs swaps the global logger.
func TestDispatchTCCStatusCarriesDenialVerdict(t *testing.T) {
	logs := captureLogs(t)
	payload, err := json.Marshal(ipc.TCCStatus{
		ScreenRecordingState: "denied",
		DenialVerdict:        "requirement_mismatch",
		CheckedAt:            time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	s := &Session{UID: 501, SessionID: "tcc-verdict", AllowedScopes: []string{"desktop"}}
	(&Broker{}).dispatchHelperMessage(s, &ipc.Envelope{Type: ipc.TypeTCCStatus, Payload: payload})

	if !strings.Contains(logs.String(), "denialVerdict=requirement_mismatch") {
		t.Fatalf("TCC log line lacks denialVerdict; logs:\n%s", logs.String())
	}
	if got := s.GetTCCStatus(); got == nil || got.DenialVerdict != "requirement_mismatch" {
		t.Fatalf("stored TCC status = %+v, want the verdict kept", got)
	}

	old := &Session{UID: 501, SessionID: "tcc-old-helper", AllowedScopes: []string{"desktop"}}
	(&Broker{}).dispatchHelperMessage(old, &ipc.Envelope{Type: ipc.TypeTCCStatus,
		Payload: []byte(`{"screenRecording":false,"accessibility":true,"fullDiskAccess":true,"checkedAt":"2026-11-01T00:00:00Z"}`)})
	if got := old.GetTCCStatus(); got == nil || got.DenialVerdict != "" {
		t.Fatalf("old helper status = %+v, want no verdict", got)
	}
}

func TestClipboardSummaryNeedsDesktopScope(t *testing.T) {
	t.Parallel()
	session := &Session{AllowedScopes: []string{"tray"}}
	if shouldForwardUnsolicitedHelperMessage(session, &ipc.Envelope{Type: ipc.TypeDesktopClipboardSummary}) {
		t.Fatal("a helper without the desktop scope must not report desktop clipboard summaries")
	}
}

func TestSessionAudioNeedsDesktopScope(t *testing.T) {
	t.Parallel()
	session := &Session{AllowedScopes: []string{"tray", "notify"}}
	if shouldForwardUnsolicitedHelperMessage(session, &ipc.Envelope{Type: ipc.TypeDesktopSessionAudio}) {
		t.Fatal("a helper without the desktop scope must not report the sound of a desktop session")
	}
}

// #9182: a helper-hosted session trickles its late ICE candidates to the
// service. Only a desktop-scoped helper may.
func TestLocalICECandidateNeedsDesktopScope(t *testing.T) {
	t.Parallel()
	env := &ipc.Envelope{Type: ipc.TypeDesktopLocalICECandidate}
	if shouldForwardUnsolicitedHelperMessage(&Session{AllowedScopes: []string{"tray"}}, env) {
		t.Fatal("a helper without the desktop scope must not trickle desktop ICE candidates")
	}
	if !shouldForwardUnsolicitedHelperMessage(&Session{AllowedScopes: []string{"desktop"}}, env) {
		t.Fatal("a desktop-scoped helper's ICE candidates must be forwarded")
	}
}

// The system helper's clipboard read through the user helper (#8393) is a
// desktop-session request: forwarded for a helper with the desktop scope only.
func TestShouldForwardDesktopClipboardReadNeedsDesktopScope(t *testing.T) {
	t.Parallel()

	env := &ipc.Envelope{Type: ipc.TypeDesktopClipboardRead}
	if !shouldForwardUnsolicitedHelperMessage(&Session{AllowedScopes: []string{"desktop"}}, env) {
		t.Fatal("desktop_clipboard_read from a desktop-scoped helper was dropped")
	}
	if shouldForwardUnsolicitedHelperMessage(&Session{AllowedScopes: []string{"notify", "clipboard", "run_as_user"}}, env) {
		t.Fatal("desktop_clipboard_read from a helper without the desktop scope was forwarded")
	}
}

// Through the dispatch itself: the request must reach onMessage (the
// heartbeat's handler) for a desktop-scoped helper, and never otherwise.
func TestBrokerDispatchesDesktopClipboardReadOnlyWithDesktopScope(t *testing.T) {
	for _, tc := range []struct {
		name   string
		scopes []string
		want   bool
	}{
		{"desktop scope", []string{"notify", "tray", "clipboard", "desktop"}, true},
		{"user helper scopes", []string{"notify", "clipboard", "run_as_user"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got []string
			b := New("/tmp/clip-read-dispatch.sock", func(_ *Session, env *ipc.Envelope) { got = append(got, env.Type) })
			s := &Session{AllowedScopes: tc.scopes}
			b.dispatchHelperMessage(s, &ipc.Envelope{ID: "clip-read-1", Type: ipc.TypeDesktopClipboardRead, Payload: []byte(`{"sessionId":"d1"}`)})
			if (len(got) == 1 && got[0] == ipc.TypeDesktopClipboardRead) != tc.want {
				t.Fatalf("onMessage calls = %v, want forwarded=%v", got, tc.want)
			}
		})
	}
}
