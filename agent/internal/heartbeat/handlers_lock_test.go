package heartbeat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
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
	return sessionLockTarget{label: label, lock: func(context.Context) lockOutcome { return lockOutcome{status: lockRequested} }}
}

func lockedTarget(label string) sessionLockTarget {
	return sessionLockTarget{label: label, lock: func(context.Context) lockOutcome { return lockOutcome{status: lockLocked} }}
}

func failTarget(label, msg string) sessionLockTarget {
	return failedLockTarget(label, errors.New(msg))
}

// stubLinuxSessions replaces the Linux session calls for one test.
func stubLinuxSessions(t *testing.T, sessions []linuxsession.GraphicalSession, truncated bool, listErr error, lock func(id string) error) {
	t.Helper()
	stubLinuxListing(t, linuxsession.LockListing{Sessions: sessions, Truncated: truncated}, listErr, lock)
}

func stubLinuxListing(t *testing.T, listing linuxsession.LockListing, listErr error, lock func(id string) error) {
	t.Helper()
	prevList, prevLock := listLinuxSessions, lockLinuxSession
	listLinuxSessions = func(context.Context) (linuxsession.LockListing, error) { return listing, listErr }
	lockLinuxSession = lock
	t.Cleanup(func() { listLinuxSessions, lockLinuxSession = prevList, prevLock })
}

// stubLockState replaces the Windows session lock-state reader for one test
// and shortens the watch window. Each call returns the next scripted state;
// the last one repeats.
type lockState struct{ locked, known, disconnected bool }

func stubLockState(t *testing.T, states ...lockState) *atomic.Int32 {
	t.Helper()
	prevQuery, prevWindow, prevPoll := querySessionLockState, lockVerifyWindow, lockVerifyPoll
	var calls atomic.Int32
	var mu sync.Mutex
	querySessionLockState = func(string) sessionbroker.SessionLockReading {
		mu.Lock()
		defer mu.Unlock()
		n := int(calls.Add(1)) - 1
		if n >= len(states) {
			n = len(states) - 1
		}
		st := states[n]
		return sessionbroker.SessionLockReading{
			Locked: st.locked, LockKnown: st.known,
			Disconnected: st.disconnected, ConnectKnown: true,
		}
	}
	lockVerifyWindow, lockVerifyPoll = 60*time.Millisecond, 5*time.Millisecond
	switch {
	case states[len(states)-1].locked:
		lockVerifyWindow = 10 * time.Second // ends when that is read
	case len(states) > 1:
		lockVerifyWindow = 500 * time.Millisecond // time to read them all on a busy machine
	}
	t.Cleanup(func() { querySessionLockState, lockVerifyWindow, lockVerifyPoll = prevQuery, prevWindow, prevPoll })
	return &calls
}

func stringList(t *testing.T, data map[string]any, key string) []string {
	t.Helper()
	raw, ok := data[key].([]any)
	if !ok {
		t.Fatalf("%s = %#v, want a list", key, data[key])
	}
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		out = append(out, v.(string))
	}
	return out
}

func failedList(t *testing.T, data map[string]any) []map[string]any {
	t.Helper()
	raw, _ := data["failedSessions"].([]any)
	out := make([]map[string]any, 0, len(raw))
	for _, v := range raw {
		out = append(out, v.(map[string]any))
	}
	return out
}

func TestLockUserSessions_NoTargetIsAnError(t *testing.T) {
	r := lockUserSessions(context.Background(), nil)
	if r.Status != "failed" || !strings.Contains(r.Error, "no signed-in user session") {
		t.Fatalf("got %q %q, want a failure saying nobody is signed in", r.Status, r.Error)
	}
}

func TestLockUserSessions_SeparatesLockedFromRequested(t *testing.T) {
	r := lockUserSessions(context.Background(), []sessionLockTarget{
		lockedTarget("session 1 (ana)"), okTarget("session 2 (bo)"),
	})
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s), want completed", r.Status, r.Error)
	}
	data := lockResultData(t, r)
	if data["command"] != tools.CmdLock {
		t.Fatalf("command = %v", data["command"])
	}
	if got := stringList(t, data, "lockedSessions"); strings.Join(got, "|") != "session 1 (ana)" {
		t.Fatalf("lockedSessions = %v", got)
	}
	if got := stringList(t, data, "lockRequestedSessions"); strings.Join(got, "|") != "session 2 (bo)" {
		t.Fatalf("lockRequestedSessions = %v", got)
	}
	if _, ok := data["failedSessions"]; ok {
		t.Fatalf("failedSessions present on a clean run: %v", data["failedSessions"])
	}
}

func TestLockUserSessions_PartialFailureStillSucceedsAndReportsIt(t *testing.T) {
	r := lockUserSessions(context.Background(), []sessionLockTarget{
		okTarget("session 1 (ana)"), failTarget("session 3 (bo)", "ipc closed"),
	})
	if r.Status != "completed" {
		t.Fatalf("status = %q, want completed when one session was asked to lock", r.Status)
	}
	failed := failedList(t, lockResultData(t, r))
	if len(failed) != 1 || failed[0]["session"] != "session 3 (bo)" || !strings.Contains(failed[0]["error"].(string), "ipc closed") {
		t.Fatalf("failedSessions = %v", failed)
	}
}

func TestLockUserSessions_EverySessionFailingIsAnError(t *testing.T) {
	r := lockUserSessions(context.Background(), []sessionLockTarget{failTarget("session 1 (ana)", "start: file not found")})
	if r.Status != "failed" {
		t.Fatalf("status = %q, want failed", r.Status)
	}
	if !strings.Contains(r.Error, "session 1 (ana)") || !strings.Contains(r.Error, "file not found") {
		t.Fatalf("error = %q, want the session and the reason", r.Error)
	}
}

// Sessions are locked a few at a time, never more than lockParallelism at
// once, and the result lists them in the targets' order whatever order they
// finish in.
func TestLockUserSessions_ParallelBoundedAndStableOrder(t *testing.T) {
	const n = 11
	var running, peak atomic.Int32
	targets := make([]sessionLockTarget, 0, n)
	want := make([]string, 0, n)
	for i := range n {
		label := fmt.Sprintf("session %02d", i)
		want = append(want, label)
		delay := time.Duration(n-i) * 2 * time.Millisecond // later targets finish first
		targets = append(targets, sessionLockTarget{label: label, lock: func(context.Context) lockOutcome {
			now := running.Add(1)
			for {
				p := peak.Load()
				if now <= p || peak.CompareAndSwap(p, now) {
					break
				}
			}
			time.Sleep(delay)
			running.Add(-1)
			return lockOutcome{status: lockLocked}
		}})
	}
	r := lockUserSessions(context.Background(), targets)
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s)", r.Status, r.Error)
	}
	if got := stringList(t, lockResultData(t, r), "lockedSessions"); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("lockedSessions = %v, want %v", got, want)
	}
	if p := peak.Load(); p > lockParallelism || p < 2 {
		t.Fatalf("peak concurrency = %d, want between 2 and %d", p, lockParallelism)
	}
}

// When the command's time runs out, sessions not yet started are reported as
// not locked instead of being waited for or silently dropped.
func TestLockUserSessions_TimeoutReportsTheSessionsNotAttempted(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	release := make(chan struct{})
	targets := make([]sessionLockTarget, 0, lockParallelism+2)
	for i := range lockParallelism {
		targets = append(targets, sessionLockTarget{label: fmt.Sprintf("busy %d", i), lock: func(context.Context) lockOutcome {
			<-release
			return lockOutcome{status: lockLocked}
		}})
	}
	targets = append(targets, okTarget("late 1"), okTarget("late 2"))
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
		time.Sleep(10 * time.Millisecond)
		close(release)
	}()
	r := lockUserSessions(ctx, targets)
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s)", r.Status, r.Error)
	}
	data := lockResultData(t, r)
	if got := stringList(t, data, "lockedSessions"); len(got) != lockParallelism {
		t.Fatalf("lockedSessions = %v", got)
	}
	failed := failedList(t, data)
	if len(failed) != 2 || failed[0]["session"] != "late 1" || failed[1]["session"] != "late 2" ||
		!strings.Contains(failed[0]["error"].(string), "ran out of time") {
		t.Fatalf("failedSessions = %v, want the two sessions never started", failed)
	}
}

func TestHelperLockTarget_RunsLockWorkStationAsTheUser(t *testing.T) {
	t.Setenv("SystemRoot", `C:\Windows`)
	stubLockState(t, lockState{locked: true, known: true})
	s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
	if out := helperLockTarget("session 1 (ana)", "1", s).lock(context.Background()); out.status != lockLocked {
		t.Fatalf("outcome = %+v, want locked", out)
	}
	if len(s.calls) != 1 || s.calls[0].command != `C:\Windows\System32\rundll32.exe` ||
		strings.Join(s.calls[0].args, " ") != "user32.dll,LockWorkStation" {
		t.Fatalf("calls = %+v", s.calls)
	}
}

func TestHelperLockTarget_ReportsTransportHelperAndExitFailures(t *testing.T) {
	calls := stubLockState(t, lockState{locked: true, known: true})
	for name, reply := range map[string]lockReply{
		"transport": {err: errors.New("ipc closed")},
		"helper":    {helper: "start: file not found"},
		"exit":      {exitCode: 5},
	} {
		s := &scriptedLockSender{t: t, replies: []lockReply{reply}}
		if out := helperLockTarget("session 1 (ana)", "1", s).lock(context.Background()); out.status != lockFailed || out.err == nil {
			t.Fatalf("%s: outcome = %+v, want failed with a reason", name, out)
		}
	}
	if calls.Load() != 0 {
		t.Fatalf("lock state read %d times after a failed request, want 0", calls.Load())
	}
}

// After the helper runs LockWorkStation the agent reads the session's lock
// state as SYSTEM: locked is reported as locked, a session that reads as
// unlocked for the whole window as not locked, and an unreadable state as
// requested.
func TestHelperLockTarget_VerifiesTheSessionLocked(t *testing.T) {
	cases := []struct {
		name   string
		states []lockState
		want   lockStatus
		err    string
	}{
		{"locked at once", []lockState{{locked: true, known: true}}, lockLocked, ""},
		{"locks a moment later", []lockState{{known: true}, {known: true}, {locked: true, known: true}}, lockLocked, ""},
		{"stays unlocked", []lockState{{known: true}}, lockFailed, errSessionDidNotLock},
		{"unreadable", []lockState{{}}, lockRequested, ""},
		{"unreadable after reading unlocked", []lockState{{known: true}, {}}, lockFailed, errSessionDidNotLock},
		// A remote desktop can disconnect without the user signing out.
		{"unlocked but disconnected", []lockState{{known: true, disconnected: true}}, lockDisconnected, ""},
		{"disconnects after the request", []lockState{{known: true}, {known: true}, {known: true, disconnected: true}}, lockDisconnected, ""},
		// Judged on the latest read: reconnected and still unlocked fails.
		{"reconnects unlocked", []lockState{{known: true, disconnected: true}, {known: true}}, lockFailed, errSessionDidNotLock},
		{"disconnected and lock state unreadable", []lockState{{disconnected: true}}, lockRequested, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stubLockState(t, tc.states...)
			s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
			out := helperLockTarget("session 1 (ana)", "1", s).lock(context.Background())
			if out.status != tc.want {
				t.Fatalf("status = %v (%v), want %v", out.status, out.err, tc.want)
			}
			if tc.err != "" && (out.err == nil || out.err.Error() != tc.err) {
				t.Fatalf("err = %v, want %q", out.err, tc.err)
			}
		})
	}
}

// A disconnected session counts as secured for the command: it is listed
// under disconnectedSessions, not as a failure, and alone it is a success.
func TestLockUserSessions_DisconnectedSessionIsSecuredNotFailed(t *testing.T) {
	disconnected := sessionLockTarget{label: "session 3 (bo)", lock: func(context.Context) lockOutcome {
		return lockOutcome{status: lockDisconnected}
	}}
	r := lockUserSessions(context.Background(), []sessionLockTarget{disconnected})
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s), want completed", r.Status, r.Error)
	}
	data := lockResultData(t, r)
	if got := stringList(t, data, "disconnectedSessions"); strings.Join(got, "|") != "session 3 (bo)" {
		t.Fatalf("disconnectedSessions = %v", got)
	}
	if _, ok := data["failedSessions"]; ok {
		t.Fatalf("failedSessions = %v, want none", data["failedSessions"])
	}

	r = lockUserSessions(context.Background(), []sessionLockTarget{lockedTarget("session 1 (ana)"), disconnected})
	data = lockResultData(t, r)
	if got := stringList(t, data, "lockedSessions"); len(got) != 1 || len(stringList(t, data, "disconnectedSessions")) != 1 {
		t.Fatalf("result = %v", data)
	}
}

func TestVerifyWindowsLock_IsBoundedInTime(t *testing.T) {
	calls := stubLockState(t, lockState{known: true})
	start := time.Now()
	if out := verifyWindowsLock(context.Background(), "1"); out.status != lockFailed {
		t.Fatalf("outcome = %+v", out)
	}
	if elapsed := time.Since(start); elapsed > lockVerifyWindow+500*time.Millisecond {
		t.Fatalf("watched for %v, want about %v", elapsed, lockVerifyWindow)
	}
	if calls.Load() < 2 {
		t.Fatalf("read the state %d times, want it re-read inside the window", calls.Load())
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	lockVerifyWindow = time.Hour
	start = time.Now()
	out := verifyWindowsLock(ctx, "1")
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("a cancelled command still watched for %v", elapsed)
	}
	// Cut short before the window ended: not watched long enough to say the
	// session did not lock, so it is reported as requested.
	if out.status != lockRequested {
		t.Fatalf("cut-short outcome = %+v, want requested", out)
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

// A signed-in Windows session with no Breeze user helper cannot be locked; it
// is reported as not locked so the result never reads as every session.
func TestWindowsSessionsWithoutHelper_ReportsUncoveredSignedInSessions(t *testing.T) {
	helpers := []*sessionbroker.Session{{
		HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"run_as_user"}, WinSessionID: "1", Username: "ana",
	}}
	// Every helper-less session reads as connected and unlocked.
	stubSessionReadings(t, map[string]sessionbroker.SessionLockReading{
		"3": {LockKnown: true, ConnectKnown: true},
		"4": {LockKnown: true, ConnectKnown: true},
		"7": {LockKnown: true, ConnectKnown: true},
	})
	got := windowsSessionsWithoutHelper([]sessionbroker.DetectedSession{
		{Session: "0", Username: "", State: "disconnected", Type: "services"}, // services: never a user
		{Session: "1", Username: "ana", State: "active", Type: "console"},     // has a helper
		{Session: "4", Username: "cy", State: "disconnected", Type: "rdp"},    // no helper
		{Session: "3", Username: "bo", State: "active", Type: "rdp"},          // no helper
		{Session: "5", Username: "", State: "active", Type: "rdp"},            // nobody signed in
		{Session: "7", UsernameUnknown: true, State: "active", Type: "rdp"},   // signed in, name unreadable
		{Session: "6", Username: "dee", State: "connected", Type: "rdp"},      // at the logon screen
	}, helpers)
	r := lockUserSessions(context.Background(), append([]sessionLockTarget{okTarget("session 1 (ana)")}, got...))
	failed := failedList(t, lockResultData(t, r))
	if len(failed) != 3 || failed[0]["session"] != "session 3 (bo)" || failed[1]["session"] != "session 4 (cy)" ||
		failed[2]["session"] != "session 7 (unknown user)" ||
		!strings.Contains(failed[0]["error"].(string), "no Breeze user helper") {
		t.Fatalf("failedSessions = %v", failed)
	}
}

// A session whose fields could not be read is reported, not dropped: the
// sessions that were read are still checked for a helper, and "other
// sessions" says some could not be read.
func TestWindowsSessionTargets_IncompleteListingIsReported(t *testing.T) {
	prev := listWindowsSessions
	listWindowsSessions = func() ([]sessionbroker.DetectedSession, error) {
		return []sessionbroker.DetectedSession{{Session: "3", Username: "bo", State: "active", Type: "rdp"}},
			fmt.Errorf("%w (1 skipped)", sessionbroker.ErrSessionListIncomplete)
	}
	t.Cleanup(func() { listWindowsSessions = prev })

	helper := &sessionbroker.Session{
		HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"run_as_user"}, WinSessionID: "1", Username: "ana",
	}
	targets, err := windowsSessionTargets([]*sessionbroker.Session{helper})
	if err != nil {
		t.Fatal(err)
	}
	var labels []string
	for _, target := range targets {
		labels = append(labels, target.label)
	}
	if strings.Join(labels, "|") != "session 1 (ana)|session 3 (bo)|other sessions" {
		t.Fatalf("labels = %v", labels)
	}
	if out := targets[2].lock(context.Background()); out.status != lockFailed || !strings.Contains(out.err.Error(), "could not be read") {
		t.Fatalf("other sessions outcome = %+v", out)
	}
}

// When the session listing fails, the result says sessions without a helper
// may have been missed instead of reading as every session.
func TestWindowsSessionTargets_ListingFailureIsReported(t *testing.T) {
	prev := listWindowsSessions
	listWindowsSessions = func() ([]sessionbroker.DetectedSession, error) { return nil, errors.New("wts enumerate failed") }
	t.Cleanup(func() { listWindowsSessions = prev })
	stubLockState(t, lockState{locked: true, known: true})

	helper := &sessionbroker.Session{
		HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"run_as_user"}, WinSessionID: "1", Username: "ana",
	}
	targets, err := windowsSessionTargets([]*sessionbroker.Session{helper})
	if err != nil {
		t.Fatal(err)
	}
	if len(targets) != 2 || targets[1].label != "other sessions" {
		t.Fatalf("targets = %+v", targets)
	}
	out := targets[1].lock(context.Background())
	if out.status != lockFailed || !strings.Contains(out.err.Error(), "wts enumerate failed") {
		t.Fatalf("other sessions outcome = %+v", out)
	}
}

func TestLinuxLockTargets_LocksEachGraphicalSessionByID(t *testing.T) {
	var mu sync.Mutex
	var locked []string
	targets := linuxLockTargets([]linuxsession.GraphicalSession{
		{ID: "4", Username: "ana", UID: "1000"},
		{ID: "7", Username: "ana", UID: "1000"}, // the same user twice: both lock
		{ID: "", Username: "bo", UID: "1001"},   // no ID: cannot be addressed
		{ID: "2", UID: "1002"},
	}, func(id string) error { mu.Lock(); locked = append(locked, id); mu.Unlock(); return nil })
	r := lockUserSessions(context.Background(), targets)
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s)", r.Status, r.Error)
	}
	sort.Strings(locked)
	if strings.Join(locked, ",") != "2,4,7" {
		t.Fatalf("locked = %v, want sessions 2, 4 and 7", locked)
	}
	data := lockResultData(t, r)
	// Linux cannot read a session's lock state back: requested, not locked.
	if got := stringList(t, data, "lockRequestedSessions"); len(got) != 3 || got[0] != "session 2 (uid 1002)" {
		t.Fatalf("lockRequestedSessions = %v", got)
	}
	if got := stringList(t, data, "lockedSessions"); len(got) != 0 {
		t.Fatalf("lockedSessions = %v, want none on Linux", got)
	}
}

func TestSessionLockTargets_Windows_NobodySignedInIsAnError(t *testing.T) {
	stubWindowsSessions(t, nil, nil)
	if _, err := (&Heartbeat{}).sessionLockTargets("windows"); !errors.Is(err, errNobodySignedIn) {
		t.Fatalf("err = %v", err)
	}
}

// No helper and a session listing that failed: the command cannot say nobody
// is signed in, so it reports the listing failure instead.
func TestWindowsSessionTargets_NoHelperAndListingFailureIsNotNobodySignedIn(t *testing.T) {
	stubWindowsSessions(t, nil, errors.New("wts enumerate failed"))
	targets, err := windowsSessionTargets(nil)
	if err != nil {
		t.Fatalf("err = %v, want the listing failure as a target", err)
	}
	r := lockUserSessions(context.Background(), targets)
	if r.Status != "failed" || strings.Contains(r.Error, "no signed-in user session") || !strings.Contains(r.Error, "wts enumerate failed") {
		t.Fatalf("got %q %q", r.Status, r.Error)
	}
}

func TestSessionLockTargets_Linux(t *testing.T) {
	stubLinuxSessions(t, nil, false, nil, nil)
	if _, err := (&Heartbeat{}).sessionLockTargets("linux"); err == nil || !strings.Contains(err.Error(), "no signed-in graphical session") {
		t.Fatalf("no session: err = %v", err)
	}
	stubLinuxSessions(t, nil, false, errors.New("logind wedged"), nil)
	if _, err := (&Heartbeat{}).sessionLockTargets("linux"); err == nil || !strings.Contains(err.Error(), "logind wedged") {
		t.Fatalf("list failure: err = %v", err)
	}
	stubLinuxSessions(t, []linuxsession.GraphicalSession{{ID: "3", Username: "ana"}}, false, nil, func(string) error { return nil })
	targets, err := (&Heartbeat{}).sessionLockTargets("linux")
	if err != nil || len(targets) != 1 || targets[0].label != "session 3 (ana)" {
		t.Fatalf("targets = %+v, err = %v", targets, err)
	}
}

// When logind lists more sessions than the agent reads, the sessions it did
// read are locked and the rest are reported as not locked: the result is never
// full success.
func TestSessionLockTargets_Linux_TruncatedListingIsReported(t *testing.T) {
	stubLinuxSessions(t, []linuxsession.GraphicalSession{{ID: "3", Username: "ana"}}, true, nil, func(string) error { return nil })
	targets, err := (&Heartbeat{}).sessionLockTargets("linux")
	if err != nil {
		t.Fatal(err)
	}
	data := lockResultData(t, lockUserSessions(context.Background(), targets))
	if got := stringList(t, data, "lockRequestedSessions"); strings.Join(got, "|") != "session 3 (ana)" {
		t.Fatalf("lockRequestedSessions = %v", got)
	}
	failed := failedList(t, data)
	if len(failed) != 1 || failed[0]["session"] != "other sessions" || !strings.Contains(failed[0]["error"].(string), "were not locked") {
		t.Fatalf("failedSessions = %v", failed)
	}

	// Truncated with no graphical session among those read is a failure
	// (TestSessionLockTargets_Linux_OnlyTextLoginsSaysNoGraphicalSession).
	stubLinuxSessions(t, nil, true, nil, nil)
	if r := handleLockWithTargets(t, "linux"); r.Status != "failed" || !strings.Contains(r.Error, "logind listed more") {
		t.Fatalf("got %q %q", r.Status, r.Error)
	}
}

// A session logind could not describe (show-session failed or ran out of
// time) may be graphical: it is reported as not locked, never dropped.
func TestSessionLockTargets_Linux_UnreadableSessionsAreReported(t *testing.T) {
	stubLinuxListing(t, linuxsession.LockListing{
		Sessions:   []linuxsession.GraphicalSession{{ID: "3", Username: "ana"}},
		Unreadable: []string{"7"},
	}, nil, func(string) error { return nil })
	targets, err := (&Heartbeat{}).sessionLockTargets("linux")
	if err != nil {
		t.Fatal(err)
	}
	r := lockUserSessions(context.Background(), targets)
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s)", r.Status, r.Error)
	}
	failed := failedList(t, lockResultData(t, r))
	if len(failed) != 1 || failed[0]["session"] != "session 7" || !strings.Contains(failed[0]["error"].(string), "show-session failed or ran out of time") {
		t.Fatalf("failedSessions = %v", failed)
	}

	// Only unreadable sessions: not "no graphical session", since one of them
	// may be; the command fails naming them.
	stubLinuxListing(t, linuxsession.LockListing{Unreadable: []string{"7"}}, nil, nil)
	targets, err = (&Heartbeat{}).sessionLockTargets("linux")
	if err != nil {
		t.Fatal(err)
	}
	if r := lockUserSessions(context.Background(), targets); r.Status != "failed" || !strings.Contains(r.Error, "session 7") {
		t.Fatalf("got %q %q", r.Status, r.Error)
	}
}

// Only text or ssh logins, even more than the agent reads: the command says
// there is no graphical session, not that no session was locked.
func TestSessionLockTargets_Linux_OnlyTextLoginsSaysNoGraphicalSession(t *testing.T) {
	for _, truncated := range []bool{false, true} {
		stubLinuxSessions(t, nil, truncated, nil, nil)
		_, err := (&Heartbeat{}).sessionLockTargets("linux")
		if err == nil || !strings.Contains(err.Error(), "no signed-in graphical session to lock") {
			t.Fatalf("truncated=%v: err = %v", truncated, err)
		}
		r := handleLockWithTargets(t, "linux")
		if r.Status != "failed" || strings.Contains(r.Error, "no session was locked") {
			t.Fatalf("truncated=%v: got %q %q", truncated, r.Status, r.Error)
		}
	}
}

// handleLockWithTargets runs the lock command's own path for goos.
func handleLockWithTargets(t *testing.T, goos string) tools.CommandResult {
	t.Helper()
	targets, err := (&Heartbeat{}).sessionLockTargets(goos)
	if err != nil {
		return tools.NewErrorResult(err, 0)
	}
	return lockUserSessions(context.Background(), targets)
}

func TestSessionLockTargets_MacOSAndUnknownAreNotSupported(t *testing.T) {
	if _, err := (&Heartbeat{}).sessionLockTargets("darwin"); !errors.Is(err, errLockMacOS) {
		t.Fatalf("darwin: err = %v", err)
	}
	if _, err := (&Heartbeat{}).sessionLockTargets("plan9"); err == nil || !strings.Contains(err.Error(), "not supported") {
		t.Fatalf("plan9: err = %v", err)
	}
}

// stubSessionReadings replaces the Windows lock-state reader with a fixed
// reading per session ID; a session not listed reads as unreadable.
func stubSessionReadings(t *testing.T, readings map[string]sessionbroker.SessionLockReading) {
	t.Helper()
	prev := querySessionLockState
	querySessionLockState = func(id string) sessionbroker.SessionLockReading { return readings[id] }
	t.Cleanup(func() { querySessionLockState = prev })
}

func stubWindowsSessions(t *testing.T, sessions []sessionbroker.DetectedSession, err error) {
	t.Helper()
	prev := listWindowsSessions
	listWindowsSessions = func() ([]sessionbroker.DetectedSession, error) { return sessions, err }
	t.Cleanup(func() { listWindowsSessions = prev })
}

// A signed-in session with no user helper is not asked to lock, but its state
// is read as SYSTEM before it is judged (lab D1): the helper lifecycle stops a
// session's user helper when it disconnects, so a remote desktop closed
// before the Lock never has one.
func TestWindowsSessionsWithoutHelper_JudgedOnTheSessionsState(t *testing.T) {
	cases := []struct {
		name    string
		reading sessionbroker.SessionLockReading
		want    lockStatus
	}{
		{"disconnected and unlocked", sessionbroker.SessionLockReading{LockKnown: true, Disconnected: true, ConnectKnown: true}, lockDisconnected},
		{"disconnected and locked by Windows", sessionbroker.SessionLockReading{Locked: true, LockKnown: true, Disconnected: true, ConnectKnown: true}, lockDisconnected},
		{"disconnected, lock state unreadable", sessionbroker.SessionLockReading{Disconnected: true, ConnectKnown: true}, lockDisconnected},
		{"connected and locked", sessionbroker.SessionLockReading{Locked: true, LockKnown: true, ConnectKnown: true}, lockLocked},
		{"locked, connection unreadable", sessionbroker.SessionLockReading{Locked: true, LockKnown: true}, lockLocked},
		{"connected and unlocked", sessionbroker.SessionLockReading{LockKnown: true, ConnectKnown: true}, lockFailed},
		{"unreadable", sessionbroker.SessionLockReading{}, lockFailed},
		{"unlocked, connection unreadable", sessionbroker.SessionLockReading{LockKnown: true}, lockFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stubSessionReadings(t, map[string]sessionbroker.SessionLockReading{"4": tc.reading})
			targets := windowsSessionsWithoutHelper([]sessionbroker.DetectedSession{
				{Session: "4", Username: "cy", State: "disconnected", Type: "rdp"},
			}, nil)
			if len(targets) != 1 || targets[0].label != "session 4 (cy)" {
				t.Fatalf("targets = %+v", targets)
			}
			out := targets[0].lock(context.Background())
			if out.status != tc.want {
				t.Fatalf("status = %v, want %v (err %v)", out.status, tc.want, out.err)
			}
			if tc.want == lockFailed && (out.err == nil || out.err.Error() != "no Breeze user helper is connected in this session") {
				t.Fatalf("err = %v, want the no-helper text", out.err)
			}
		})
	}
}

// The lab case: the only signed-in session is a remote desktop closed before
// the Lock, so it has no helper. It is secured, and the command succeeds.
func TestWindowsSessionTargets_OnlySessionHelperlessAndDisconnectedSucceeds(t *testing.T) {
	stubWindowsSessions(t, []sessionbroker.DetectedSession{
		{Session: "0", State: "disconnected", Type: "services"},
		{Session: "3", Username: "ana", State: "disconnected", Type: "rdp"},
	}, nil)
	stubSessionReadings(t, map[string]sessionbroker.SessionLockReading{
		"3": {Locked: true, LockKnown: true, Disconnected: true, ConnectKnown: true},
	})
	targets, err := windowsSessionTargets(nil)
	if err != nil {
		t.Fatalf("err = %v, want the disconnected session as a target", err)
	}
	r := lockUserSessions(context.Background(), targets)
	if r.Status != "completed" {
		t.Fatalf("status = %q (%s)", r.Status, r.Error)
	}
	data := lockResultData(t, r)
	if got := stringList(t, data, "disconnectedSessions"); len(got) != 1 || got[0] != "session 3 (ana)" {
		t.Fatalf("disconnectedSessions = %v", got)
	}
	if failed := failedList(t, data); len(failed) != 0 {
		t.Fatalf("failedSessions = %v, want none", failed)
	}
}

// Nobody signed in keeps its own message, which does not talk about helpers.
func TestWindowsSessionTargets_NobodySignedIn(t *testing.T) {
	stubWindowsSessions(t, []sessionbroker.DetectedSession{
		{Session: "0", State: "disconnected", Type: "services"},
		{Session: "1", State: "connected", Type: "console"}, // the logon screen
	}, nil)
	_, err := windowsSessionTargets(nil)
	if err == nil || err.Error() != "lock: no signed-in user session to lock" {
		t.Fatalf("err = %v, want the nobody-signed-in message", err)
	}
}

// Someone is signed in, but no session has a helper and none reads as locked
// or disconnected: its own message, not the nobody-signed-in one (lab D2).
func TestWindowsSessionTargets_SignedInWithoutHelperHasItsOwnMessage(t *testing.T) {
	stubWindowsSessions(t, []sessionbroker.DetectedSession{
		{Session: "1", Username: "ana", State: "active", Type: "console"},
		{Session: "2", Username: "bo", State: "active", Type: "rdp"},
	}, nil)
	stubSessionReadings(t, map[string]sessionbroker.SessionLockReading{
		"1": {LockKnown: true, ConnectKnown: true}, // connected, unlocked
		// session 2 unreadable
	})
	targets, err := windowsSessionTargets(nil)
	if err != nil {
		t.Fatalf("err = %v, want the signed-in sessions as targets", err)
	}
	r := lockUserSessions(context.Background(), targets)
	if r.Status != "failed" {
		t.Fatalf("status = %q, want failed", r.Status)
	}
	if strings.Contains(r.Error, "no signed-in user session") {
		t.Fatalf("error = %q reads as nobody signed in", r.Error)
	}
	want := "lock: no session was locked: a user is signed in, but no Breeze user helper is connected in any signed-in session"
	if !strings.HasPrefix(r.Error, want) || !strings.Contains(r.Error, "session 1 (ana)") || !strings.Contains(r.Error, "session 2 (bo)") {
		t.Fatalf("error = %q, want prefix %q naming both sessions", r.Error, want)
	}
}

// When a helper-backed session also failed, the no-helper message does not
// apply: the generic one does.
func TestLockUserSessions_MixedFailuresKeepTheGenericMessage(t *testing.T) {
	r := lockUserSessions(context.Background(), []sessionLockTarget{
		failTarget("session 1 (ana)", errSessionDidNotLock),
		failedLockTarget("session 2 (bo)", errNoUserHelper),
	})
	if r.Status != "failed" || !strings.HasPrefix(r.Error, "lock: no session was locked (") {
		t.Fatalf("got %q %q", r.Status, r.Error)
	}
}

// A failed command keeps the per-session lists in its output, so the stored
// result says which session failed and why, not only the joined error.
func TestLockUserSessions_FailureKeepsThePerSessionLists(t *testing.T) {
	r := lockUserSessions(context.Background(), []sessionLockTarget{
		failTarget("session 1 (ana)", errSessionDidNotLock),
		failTarget("session 2 (bo)", "rundll32 exit 5"),
	})
	if r.Status != "failed" || r.Error == "" {
		t.Fatalf("got %q %q", r.Status, r.Error)
	}
	data := lockResultData(t, r)
	failed := failedList(t, data)
	if len(failed) != 2 || failed[0]["session"] != "session 1 (ana)" || failed[1]["error"] != "rundll32 exit 5" {
		t.Fatalf("failedSessions = %v", failed)
	}
	for _, key := range []string{"lockedSessions", "lockRequestedSessions", "disconnectedSessions"} {
		if got := stringList(t, data, key); len(got) != 0 {
			t.Fatalf("%s = %v, want empty", key, got)
		}
	}
	// Still a failure on the wire: the structured result is not set, so the
	// WebSocket leg does not present the output as a successful result.
	if r.Result != nil {
		t.Fatalf("Result = %v, want nil", r.Result)
	}
}

// A helper-backed session and a helper-less one together: the helper session
// is locked, and the helper-less one is judged on its own state beside it.
func TestWindowsSessionTargets_HelperBackedBesideHelperless(t *testing.T) {
	for _, tc := range []struct {
		name         string
		reading      sessionbroker.SessionLockReading
		wantDisc     []string
		wantFailures int
	}{
		{"helper-less connected and unlocked", sessionbroker.SessionLockReading{LockKnown: true, ConnectKnown: true}, nil, 1},
		{"helper-less disconnected", sessionbroker.SessionLockReading{LockKnown: true, Disconnected: true, ConnectKnown: true}, []string{"session 4 (cy)"}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stubWindowsSessions(t, []sessionbroker.DetectedSession{
				{Session: "1", Username: "ana", State: "active", Type: "console"},
				{Session: "4", Username: "cy", State: "disconnected", Type: "rdp"},
			}, nil)
			// Session 1 (the helper's) reads locked; session 4 as the case says.
			stubSessionReadings(t, map[string]sessionbroker.SessionLockReading{
				"1": {Locked: true, LockKnown: true, ConnectKnown: true},
				"4": tc.reading,
			})
			s := &scriptedLockSender{t: t, replies: []lockReply{{exitCode: 0}}}
			helper := &sessionbroker.Session{
				HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"run_as_user"}, WinSessionID: "1", Username: "ana",
			}
			targets, err := windowsSessionTargets([]*sessionbroker.Session{helper})
			if err != nil {
				t.Fatal(err)
			}
			// Route the helper target through the scripted sender.
			targets[0] = helperLockTarget(targets[0].label, "1", s)
			r := lockUserSessions(context.Background(), targets)
			if r.Status != "completed" {
				t.Fatalf("status = %q (%s)", r.Status, r.Error)
			}
			data := lockResultData(t, r)
			if got := stringList(t, data, "lockedSessions"); len(got) != 1 || got[0] != "session 1 (ana)" {
				t.Fatalf("lockedSessions = %v", got)
			}
			if got := stringList(t, data, "disconnectedSessions"); strings.Join(got, "|") != strings.Join(tc.wantDisc, "|") {
				t.Fatalf("disconnectedSessions = %v, want %v", got, tc.wantDisc)
			}
			failed := failedList(t, data)
			if len(failed) != tc.wantFailures {
				t.Fatalf("failedSessions = %v, want %d", failed, tc.wantFailures)
			}
			if tc.wantFailures == 1 && (failed[0]["session"] != "session 4 (cy)" || failed[0]["error"] != errNoUserHelper.Error()) {
				t.Fatalf("failedSessions = %v", failed)
			}
		})
	}
}

// An incomplete listing with no helper: a disconnected session it did read
// still counts as secured, and "other sessions" says some were not read.
// With nothing read at all, the command fails without claiming nobody is
// signed in.
func TestWindowsSessionTargets_IncompleteListingWithoutHelper(t *testing.T) {
	incomplete := fmt.Errorf("%w (1 skipped)", sessionbroker.ErrSessionListIncomplete)
	t.Run("a disconnected session was read", func(t *testing.T) {
		stubWindowsSessions(t, []sessionbroker.DetectedSession{
			{Session: "3", Username: "ana", State: "disconnected", Type: "rdp"},
		}, incomplete)
		stubSessionReadings(t, map[string]sessionbroker.SessionLockReading{
			"3": {Disconnected: true, ConnectKnown: true},
		})
		targets, err := windowsSessionTargets(nil)
		if err != nil {
			t.Fatal(err)
		}
		r := lockUserSessions(context.Background(), targets)
		if r.Status != "completed" {
			t.Fatalf("status = %q (%s)", r.Status, r.Error)
		}
		data := lockResultData(t, r)
		if got := stringList(t, data, "disconnectedSessions"); len(got) != 1 || got[0] != "session 3 (ana)" {
			t.Fatalf("disconnectedSessions = %v", got)
		}
		if failed := failedList(t, data); len(failed) != 1 || failed[0]["session"] != "other sessions" {
			t.Fatalf("failedSessions = %v", failed)
		}
	})
	t.Run("nothing was read", func(t *testing.T) {
		stubWindowsSessions(t, nil, incomplete)
		targets, err := windowsSessionTargets(nil)
		if err != nil {
			t.Fatalf("err = %v, want the incomplete listing reported as a target", err)
		}
		r := lockUserSessions(context.Background(), targets)
		if r.Status != "failed" || strings.Contains(r.Error, "no signed-in user session") ||
			strings.Contains(r.Error, "a user is signed in") || !strings.Contains(r.Error, "could not be read") {
			t.Fatalf("got %q %q", r.Status, r.Error)
		}
	})
}

// A helper reports its user as DOMAIN\user, the session listing as user. Both
// kinds of session are labelled the same way in one result (lab note).
func TestWindowsLockTargets_LabelMatchesHelperlessForm(t *testing.T) {
	helper := &sessionbroker.Session{
		HelperRole: ipc.HelperRoleUser, AllowedScopes: []string{"run_as_user"},
		WinSessionID: "2", IdentityKey: "S-1-5-21-b", Username: `PC-01\bo`,
	}
	got := windowsLockTargets([]*sessionbroker.Session{helper})
	stubSessionReadings(t, map[string]sessionbroker.SessionLockReading{"1": {LockKnown: true, ConnectKnown: true}})
	helperless := windowsSessionsWithoutHelper([]sessionbroker.DetectedSession{
		{Session: "1", Username: "ana", State: "active", Type: "console"},
	}, []*sessionbroker.Session{helper})
	if len(got) != 1 || got[0].label != "session 2 (bo)" {
		t.Fatalf("helper label = %+v, want session 2 (bo)", got)
	}
	if len(helperless) != 1 || helperless[0].label != "session 1 (ana)" {
		t.Fatalf("helper-less label = %+v, want session 1 (ana)", helperless)
	}
}
