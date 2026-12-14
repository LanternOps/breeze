package heartbeat

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
)

// A failed loginwindow kickstart with a user signed in is the expected state
// (the service is not loaded in that domain), so it must not log at warn.
func TestKickstartLoginWindowHelperDoesNotWarnWhenUserSignedIn(t *testing.T) {
	var logs bytes.Buffer
	previous := log
	log = slog.New(slog.NewTextHandler(&logs, nil))
	t.Cleanup(func() { log = previous })

	kick := func(args ...string) (int, string) {
		return 113, "Could not find service"
	}
	kickstartLoginWindowHelper(kick, true)

	out := logs.String()
	if strings.Contains(out, "level=WARN") {
		t.Fatalf("expected no warn when a user is signed in, got: %s", out)
	}
	if !strings.Contains(out, "level=INFO") || !strings.Contains(out, "exitCode=113") ||
		!strings.Contains(out, "Could not find service") {
		t.Fatalf("expected info carrying exitCode and output, got: %s", out)
	}
}

// With no user signed in a login-window session should exist, so a failed
// kickstart stays at warn.
func TestKickstartLoginWindowHelperWarnsWhenNoUserSignedIn(t *testing.T) {
	var logs bytes.Buffer
	previous := log
	log = slog.New(slog.NewTextHandler(&logs, nil))
	t.Cleanup(func() { log = previous })

	kick := func(args ...string) (int, string) {
		return 113, "Could not find service"
	}
	kickstartLoginWindowHelper(kick, false)

	out := logs.String()
	if !strings.Contains(out, "level=WARN") || !strings.Contains(out, "exitCode=113") {
		t.Fatalf("expected warn with exitCode when no user is signed in, got: %s", out)
	}
}
