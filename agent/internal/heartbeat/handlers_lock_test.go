package heartbeat

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// lockExecCall is one "exec" the lock handler asked a helper to run.
type lockExecCall struct {
	command string
	args    []string
}

// scriptedLockSender stands in for one Windows user helper's IPC session. It
// answers each exec with the next scripted reply and records what it ran.
type scriptedLockSender struct {
	t       *testing.T
	replies []lockReply
	calls   []lockExecCall
}

type lockReply struct {
	exitCode int
	err      error  // transport error from SendCommand
	helper   string // helper-reported error (spawn failure etc.)
}

func (s *scriptedLockSender) SendCommand(id, cmdType string, payload any, timeout time.Duration) (*ipc.Envelope, error) {
	s.t.Helper()
	if cmdType != ipc.TypeCommand {
		s.t.Fatalf("envelope type = %q, want %q", cmdType, ipc.TypeCommand)
	}
	cmd, ok := payload.(ipc.IPCCommand)
	if !ok {
		s.t.Fatalf("payload = %T, want ipc.IPCCommand", payload)
	}
	// The lock rides the helper's existing run_as_user "exec" command: no new
	// IPC message type, so the helper's scope check is unchanged.
	if cmd.Type != "exec" {
		s.t.Fatalf("helper command type = %q, want exec", cmd.Type)
	}
	var inner struct {
		Command        string   `json:"command"`
		Args           []string `json:"args"`
		TimeoutSeconds int      `json:"timeoutSeconds"`
	}
	if err := json.Unmarshal(cmd.Payload, &inner); err != nil {
		s.t.Fatal(err)
	}
	if inner.TimeoutSeconds <= 0 {
		s.t.Fatalf("timeoutSeconds = %d, want > 0 so the helper enforces the deadline", inner.TimeoutSeconds)
	}
	s.calls = append(s.calls, lockExecCall{command: inner.Command, args: inner.Args})
	if len(s.replies) == 0 {
		s.t.Fatalf("unexpected exec %q %v", inner.Command, inner.Args)
	}
	r := s.replies[0]
	s.replies = s.replies[1:]
	if r.err != nil {
		return nil, r.err
	}
	status := "completed"
	if r.exitCode != 0 || r.helper != "" {
		status = "failed"
	}
	var result map[string]any
	if r.helper == "" {
		result = map[string]any{"exitCode": r.exitCode, "stdout": "", "stderr": ""}
	}
	return execEnvelope(s.t, status, r.helper, result), nil
}

func lockResultData(t *testing.T, r tools.CommandResult) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal([]byte(r.Stdout), &out); err != nil {
		t.Fatalf("result stdout %q is not JSON: %v", r.Stdout, err)
	}
	return out
}

func okTarget(label string) sessionLockTarget {
	return sessionLockTarget{label: label, lock: func() error { return nil }}
}

func failTarget(label, msg string) sessionLockTarget {
	return sessionLockTarget{label: label, lock: func() error { return errors.New(msg) }}
}

// stubLinuxSessions replaces the Linux session calls for one test.
func stubLinuxSessions(t *testing.T, sessions []linuxsession.GraphicalSession, listErr error, lock func(id string) error) {
	t.Helper()
	prevList, prevLock := listLinuxSessions, lockLinuxSession
	listLinuxSessions = func(context.Context) ([]linuxsession.GraphicalSession, error) { return sessions, listErr }
	lockLinuxSession = lock
	t.Cleanup(func() { listLinuxSessions, lockLinuxSession = prevList, prevLock })
}

func TestLockUserSessions_NoTargetIsAnError(t *testing.T) {
	r := lockUserSessions(nil)
	if r.Status != "failed" || !strings.Contains(r.Error, "no signed-in user session") {
		t.Fatalf("got %q %q, want a failure saying nobody is signed in", r.Status, r.Error)
	}
}

func TestLockUserSessions_SuccessNamesTheSessionsAsRequested(t *testing.T) {
	r := lockUserSessions([]sessionLockTarget{okTarget("session 1 (ana)"), okTarget("session 2 (bo)")})
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s), want completed", r.Status, r.Error)
	}
	data := lockResultData(t, r)
	if data["command"] != tools.CmdLock {
		t.Fatalf("command = %v", data["command"])
	}
	got, _ := data["lockRequestedSessions"].([]any)
	if len(got) != 2 || got[0] != "session 1 (ana)" || got[1] != "session 2 (bo)" {
		t.Fatalf("lockRequestedSessions = %v", data["lockRequestedSessions"])
	}
	if _, ok := data["failedSessions"]; ok {
		t.Fatalf("failedSessions present on a clean run: %v", data["failedSessions"])
	}
}

func TestLockUserSessions_PartialFailureStillSucceedsAndReportsIt(t *testing.T) {
	r := lockUserSessions([]sessionLockTarget{okTarget("session 1 (ana)"), failTarget("session 3 (bo)", "ipc closed")})
	if r.Status != "completed" {
		t.Fatalf("status = %q, want completed when one session was asked to lock", r.Status)
	}
	failed, _ := lockResultData(t, r)["failedSessions"].([]any)
	if len(failed) != 1 {
		t.Fatalf("failedSessions = %v, want one entry", failed)
	}
	entry, _ := failed[0].(map[string]any)
	if entry["session"] != "session 3 (bo)" || !strings.Contains(entry["error"].(string), "ipc closed") {
		t.Fatalf("failed entry = %v", entry)
	}
}

func TestLockUserSessions_EverySessionFailingIsAnError(t *testing.T) {
	r := lockUserSessions([]sessionLockTarget{failTarget("session 1 (ana)", "start: file not found")})
	if r.Status != "failed" {
		t.Fatalf("status = %q, want failed", r.Status)
	}
	if !strings.Contains(r.Error, "session 1 (ana)") || !strings.Contains(r.Error, "file not found") {
		t.Fatalf("error = %q, want the session and the reason", r.Error)
	}
}

func TestHelperLockTarget_RunsLockWorkStationAsTheUser(t *testing.T) {
	t.Setenv("SystemRoot", `C:\Windows`)
	s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	if err := helperLockTarget("session 1 (ana)", s).lock(); err != nil {
		t.Fatal(err)
	}
	if len(s.calls) != 1 || s.calls[0].command != `C:\Windows\System32\rundll32.exe` ||
		strings.Join(s.calls[0].args, " ") != "user32.dll,LockWorkStation" {
		t.Fatalf("calls = %+v", s.calls)
	}
}

func TestHelperLockTarget_ReportsTransportHelperAndExitFailures(t *testing.T) {
	for name, reply := range map[string]lockReply{
		"transport": {err: errors.New("ipc closed")},
		"helper":    {helper: "start: file not found"},
		"exit":      {exitCode: 5},
	} {
		s := &scriptedLockSender{t: t, replies: []lockReply{reply}}
		if err := helperLockTarget("session 1 (ana)", s).lock(); err == nil {
			t.Fatalf("%s: lock() = nil, want an error", name)
		}
	}
}

func TestWindowsLockTargets_OnePerSessionAndUser_UserHelpersWithRunAsUserOnly(t *testing.T) {
	user := func(win, sid, name string, pid int) *sessionbroker.Session {
		return &sessionbroker.Session{
			HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"notify", "run_as_user"},
			WinSessionID: win, IdentityKey: sid, Username: name, PID: pid,
		}
	}
	system := &sessionbroker.Session{HelperRole: ipc.HelperRoleSystem, AllowedScopes: []string{"*"}, WinSessionID: "1", PID: 9}
	noScope := &sessionbroker.Session{HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"notify"}, WinSessionID: "4", PID: 10}
	older := user("2", "S-1-5-21-a", "ana", 20)
	newer := user("2", "S-1-5-21-a", "ana", 21)
	other := user("1", "S-1-5-21-b", "bo", 30)
	// A helper claiming another user's session adds a target; it does not
	// displace that session's own helper, even with a higher PID.
	claimant := user("1", "S-1-5-21-c", "cy", 99)

	got := windowsLockTargets([]*sessionbroker.Session{newer, system, noScope, other, older, claimant, nil})
	labels := make([]string, 0, len(got))
	for _, target := range got {
		labels = append(labels, target.label)
	}
	want := []string{"session 1 (bo)", "session 1 (cy)", "session 2 (ana)"}
	if strings.Join(labels, "|") != strings.Join(want, "|") {
		t.Fatalf("labels = %q, want %q", labels, want)
	}
}

func TestLinuxLockTargets_LocksEachGraphicalSessionByID(t *testing.T) {
	var locked []string
	targets := linuxLockTargets([]linuxsession.GraphicalSession{
		{ID: "4", Username: "ana", UID: "1000"},
		{ID: "7", Username: "ana", UID: "1000"}, // the same user twice: both lock
		{ID: "", Username: "bo", UID: "1001"},   // no ID: cannot be addressed
		{ID: "2", UID: "1002"},
	}, func(id string) error { locked = append(locked, id); return nil })
	r := lockUserSessions(targets)
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s)", r.Status, r.Error)
	}
	if strings.Join(locked, ",") != "2,4,7" {
		t.Fatalf("locked = %v, want sessions 2, 4 and 7", locked)
	}
	got, _ := lockResultData(t, r)["lockRequestedSessions"].([]any)
	if len(got) != 3 || got[0] != "session 2 (uid 1002)" {
		t.Fatalf("lockRequestedSessions = %v", got)
	}
}

func TestSessionLockTargets_Windows_NoHelperIsAnError(t *testing.T) {
	if _, err := (&Heartbeat{}).sessionLockTargets("windows"); err == nil || !strings.Contains(err.Error(), "no Breeze user helper") {
		t.Fatalf("err = %v", err)
	}
}

func TestSessionLockTargets_Linux(t *testing.T) {
	stubLinuxSessions(t, nil, nil, nil)
	if _, err := (&Heartbeat{}).sessionLockTargets("linux"); err == nil || !strings.Contains(err.Error(), "no signed-in graphical session") {
		t.Fatalf("no session: err = %v", err)
	}
	stubLinuxSessions(t, nil, errors.New("logind wedged"), nil)
	if _, err := (&Heartbeat{}).sessionLockTargets("linux"); err == nil || !strings.Contains(err.Error(), "logind wedged") {
		t.Fatalf("list failure: err = %v", err)
	}
	stubLinuxSessions(t, []linuxsession.GraphicalSession{{ID: "3", Username: "ana"}}, nil, func(string) error { return nil })
	targets, err := (&Heartbeat{}).sessionLockTargets("linux")
	if err != nil || len(targets) != 1 || targets[0].label != "session 3 (ana)" {
		t.Fatalf("targets = %+v, err = %v", targets, err)
	}
}

func TestSessionLockTargets_MacOSAndUnknownAreNotSupported(t *testing.T) {
	if _, err := (&Heartbeat{}).sessionLockTargets("darwin"); !errors.Is(err, errLockMacOS) {
		t.Fatalf("darwin: err = %v", err)
	}
	if _, err := (&Heartbeat{}).sessionLockTargets("plan9"); err == nil || !strings.Contains(err.Error(), "not supported") {
		t.Fatalf("plan9: err = %v", err)
	}
}
