package heartbeat

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// lockExecCall is one "exec" the lock handler asked a helper to run.
type lockExecCall struct {
	command string
	args    []string
}

// scriptedLockSender stands in for one user helper's IPC session. It answers
// each exec with the next scripted reply and records what it was asked to run.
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

func TestLockUserSessions_NoSessionIsAnError(t *testing.T) {
	for _, goos := range []string{"windows", "linux"} {
		r := lockUserSessions(goos, nil)
		if r.Status != "failed" {
			t.Fatalf("%s: status = %q, want failed when nobody is signed in", goos, r.Status)
		}
		if !strings.Contains(r.Error, "no signed-in user session") {
			t.Fatalf("%s: error = %q, want it to say no signed-in user session", goos, r.Error)
		}
	}
}

func TestLockUserSessions_SuccessNamesTheLockedSessions(t *testing.T) {
	s1 := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	s2 := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	r := lockUserSessions("windows", []sessionLockTarget{
		{label: "session 1", sender: s1},
		{label: "session 2", sender: s2},
	})
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s), want completed", r.Status, r.Error)
	}
	data := lockResultData(t, r)
	if data["command"] != tools.CmdLock {
		t.Fatalf("command = %v", data["command"])
	}
	got, _ := data["lockedSessions"].([]any)
	if len(got) != 2 || got[0] != "session 1" || got[1] != "session 2" {
		t.Fatalf("lockedSessions = %v", data["lockedSessions"])
	}
	if _, ok := data["failedSessions"]; ok {
		t.Fatalf("failedSessions present on a clean run: %v", data["failedSessions"])
	}
}

func TestLockUserSessions_PartialFailureStillSucceedsAndReportsIt(t *testing.T) {
	ok := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	down := &scriptedLockSender{t: t, replies: []lockReply{{err: errors.New("ipc closed")}}}
	r := lockUserSessions("windows", []sessionLockTarget{
		{label: "session 1", sender: ok},
		{label: "session 3", sender: down},
	})
	if r.Status != "completed" {
		t.Fatalf("status = %q, want completed when one session was locked", r.Status)
	}
	data := lockResultData(t, r)
	failed, _ := data["failedSessions"].([]any)
	if len(failed) != 1 {
		t.Fatalf("failedSessions = %v, want one entry", data["failedSessions"])
	}
	entry, _ := failed[0].(map[string]any)
	if entry["session"] != "session 3" || !strings.Contains(entry["error"].(string), "ipc closed") {
		t.Fatalf("failed entry = %v", entry)
	}
}

func TestLockUserSessions_AllSessionsFailingIsAnError(t *testing.T) {
	s := &scriptedLockSender{t: t, replies: []lockReply{{helper: "start: file not found"}}}
	r := lockUserSessions("windows", []sessionLockTarget{{label: "session 1", sender: s}})
	if r.Status != "failed" {
		t.Fatalf("status = %q, want failed", r.Status)
	}
	if !strings.Contains(r.Error, "session 1") || !strings.Contains(r.Error, "file not found") {
		t.Fatalf("error = %q, want the session and the helper's reason", r.Error)
	}
}

func TestLockUserSessions_WindowsRunsLockWorkStationInTheUsersSession(t *testing.T) {
	t.Setenv("SystemRoot", `C:\Windows`)
	s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	if r := lockUserSessions("windows", []sessionLockTarget{{label: "session 1", sender: s}}); r.Status != "completed" {
		t.Fatalf("status = %q (%s)", r.Status, r.Error)
	}
	want := lockExecCall{command: `C:\Windows\System32\rundll32.exe`, args: []string{"user32.dll,LockWorkStation"}}
	if len(s.calls) != 1 || s.calls[0].command != want.command || strings.Join(s.calls[0].args, " ") != strings.Join(want.args, " ") {
		t.Fatalf("calls = %+v, want %+v", s.calls, want)
	}
}

func TestLockUserSessions_LinuxFallsBackToDmTool(t *testing.T) {
	s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 1}, {exitCode: 0}}}
	r := lockUserSessions("linux", []sessionLockTarget{{label: "uid 1000", sender: s}})
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s)", r.Status, r.Error)
	}
	if len(s.calls) != 2 || s.calls[0].command != "loginctl" || s.calls[0].args[0] != "lock-session" ||
		s.calls[1].command != "dm-tool" || s.calls[1].args[0] != "lock" {
		t.Fatalf("calls = %+v, want loginctl lock-session then dm-tool lock", s.calls)
	}
}

func TestLockUserSessions_LinuxBothToolsFailingIsAnError(t *testing.T) {
	s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 1}, {helper: "start: executable file not found"}}}
	r := lockUserSessions("linux", []sessionLockTarget{{label: "uid 1000", sender: s}})
	if r.Status != "failed" {
		t.Fatalf("status = %q, want failed", r.Status)
	}
	if !strings.Contains(r.Error, "loginctl") || !strings.Contains(r.Error, "dm-tool") {
		t.Fatalf("error = %q, want both attempts named", r.Error)
	}
}

func TestLockUserSessions_MacOSIsNotSupportedAndSendsNothing(t *testing.T) {
	s := &scriptedLockSender{t: t}
	r := lockUserSessions("darwin", []sessionLockTarget{{label: "uid 501", sender: s}})
	if r.Status != "failed" {
		t.Fatalf("status = %q, want failed", r.Status)
	}
	if !strings.Contains(r.Error, "not supported on macOS") {
		t.Fatalf("error = %q", r.Error)
	}
	if len(s.calls) != 0 {
		t.Fatalf("macOS sent %d execs, want none", len(s.calls))
	}
}

func TestLockUserSessions_UnknownOSIsNotSupported(t *testing.T) {
	r := lockUserSessions("plan9", []sessionLockTarget{{label: "x", sender: &scriptedLockSender{t: t}}})
	if r.Status != "failed" || !strings.Contains(r.Error, "not supported") {
		t.Fatalf("got %q %q", r.Status, r.Error)
	}
}

func TestHandleLock_NoBrokerIsAnError(t *testing.T) {
	r := handleLock(&Heartbeat{}, Command{ID: "c1", Type: tools.CmdLock})
	if r.Status != "failed" {
		t.Fatalf("status = %q, want failed without a session broker", r.Status)
	}
}

func TestLockTargetsFrom_OnlyUserHelpersWithRunAsUser_OnePerSession(t *testing.T) {
	user := func(win, sid string, pid int) *sessionbroker.Session {
		return &sessionbroker.Session{
			HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"notify", "run_as_user"},
			WinSessionID: win, IdentityKey: sid, PID: pid,
		}
	}
	system := &sessionbroker.Session{HelperRole: ipc.HelperRoleSystem, AllowedScopes: []string{"*"}, WinSessionID: "1", PID: 9}
	noScope := &sessionbroker.Session{HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"notify"}, WinSessionID: "4", PID: 10}
	older := user("2", "S-1-5-21-a", 20)
	newer := user("2", "S-1-5-21-a", 21)
	other := user("1", "S-1-5-21-b", 30)

	got := lockTargetsFrom("windows", []*sessionbroker.Session{newer, system, noScope, other, older, nil})
	if len(got) != 2 {
		t.Fatalf("targets = %+v, want sessions 1 and 2 only", got)
	}
	if got[0].label != "session 1" || got[1].label != "session 2" {
		t.Fatalf("labels = %q, %q", got[0].label, got[1].label)
	}
	if got[1].sender != newer {
		t.Fatalf("duplicate session kept the older helper")
	}
	if got := lockTargetsFrom("linux", []*sessionbroker.Session{{HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"run_as_user"}, IdentityKey: "1000", Username: "ana"}}); len(got) != 1 || got[0].label != "user ana" {
		t.Fatalf("linux targets = %+v", got)
	}
}
