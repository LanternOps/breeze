package collectors

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// listDetector returns whatever list the test set last.
type listDetector struct {
	sessions []sessionbroker.DetectedSession
	err      error
	calls    int
}

func (d *listDetector) ListSessions() ([]sessionbroker.DetectedSession, error) {
	d.calls++
	return d.sessions, d.err
}

func (d *listDetector) WatchSessions(context.Context) <-chan sessionbroker.SessionEvent {
	ch := make(chan sessionbroker.SessionEvent)
	close(ch)
	return ch
}

// winSession is a session as detector_windows.go reports it: Display is always
// "windows", IsRemote is never set, and Type carries the protocol.
func winSession(user, id, typ, state string) sessionbroker.DetectedSession {
	return sessionbroker.DetectedSession{Username: user, Session: id, Type: typ, State: state, Display: "windows"}
}

// servicesSession is session 0, which Windows always lists, without a user.
var servicesSession = winSession("", "0", "services", "disconnected")

const testBoot = uint64(1_800_000_000)

// typeTestCollector is a collector whose agent has reported sessions before
// (the state file exists), so open sessions are read as they are.
func typeTestCollector(t *testing.T, path string, d *listDetector) *SessionCollector {
	t.Helper()
	return &SessionCollector{
		detector:        d,
		sessions:        map[string]UserSession{},
		principalReader: func(string, string, uint32) *SessionPrincipal { return nil },
		types: sessionTypeMemory{
			path:     func() string { return path },
			bootTime: func() (uint64, error) { return testBoot, nil },
		},
	}
}

func usedStateFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "session_types.json")
	if err := os.WriteFile(path, []byte(`{"bootTime":1800000000,"types":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func typesByUser(t *testing.T, c *SessionCollector) map[string]string {
	t.Helper()
	rows, err := c.Collect()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, r := range rows {
		got[r.Username] = r.SessionType
	}
	return got
}

func TestInferSessionTypeWindows(t *testing.T) {
	for typ, want := range map[string]string{"rdp": "rdp", "console": "console", "": "console"} {
		if got := inferSessionType(winSession("alice", "2", typ, "active")); got != want {
			t.Errorf("type %q = %q, want %q", typ, got, want)
		}
	}
}

func TestWindowsSessionKeepsItsTypeWhileItLasts(t *testing.T) {
	d := &listDetector{sessions: []sessionbroker.DetectedSession{
		winSession("alice", "1", "console", "active"),
		winSession("bob", "2", "rdp", "active"),
	}}
	c := typeTestCollector(t, usedStateFile(t), d)
	start := time.Date(2026, 6, 11, 12, 0, 0, 0, time.UTC)
	c.refreshSessions(start)
	want := map[string]string{"alice": "console", "bob": "rdp"}
	if got := typesByUser(t, c); got["alice"] != want["alice"] || got["bob"] != want["bob"] {
		t.Fatalf("first list = %v, want %v", got, want)
	}

	// WTSClientProtocolType is 0 once the client is gone, so the detector
	// calls a disconnected RDP session "console"; and alice now connects to
	// her console session over RDP. Neither is a new session.
	d.sessions = []sessionbroker.DetectedSession{
		winSession("alice", "1", "rdp", "active"),
		winSession("bob", "2", "console", "disconnected"),
	}
	c.refreshSessions(start.Add(time.Hour))
	if got := typesByUser(t, c); got["alice"] != want["alice"] || got["bob"] != want["bob"] {
		t.Fatalf("after the protocol changed = %v, want %v", got, want)
	}
	for _, s := range c.sessions {
		if !s.LoginAt.Equal(start) {
			t.Errorf("%s started again at %v", s.Username, s.LoginAt)
		}
	}
}

// The API joins a session with its row by user, type and id. Until this
// change every Windows session was sent as "console", so the sessions open
// while the agent is updated must go on as "console".
func TestSessionsOpenDuringTheUpdateKeepConsole(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data", "session_types.json") // not there yet
	d := &listDetector{sessions: []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active")}}

	updated := typeTestCollector(t, path, d)
	updated.refreshSessions(time.Now())
	if got := typesByUser(t, updated); got["bob"] != "console" {
		t.Fatalf("open session = %v, want console", got)
	}

	// A session that starts after the update gets its own type.
	d.sessions = append(d.sessions, winSession("carol", "3", "rdp", "active"))
	updated.refreshSessions(time.Now())
	if got := typesByUser(t, updated); got["bob"] != "console" || got["carol"] != "rdp" {
		t.Fatalf("after carol signed in = %v", got)
	}

	// The next agent start (the next update) changes neither, although carol
	// has disconnected and bob is active.
	d.sessions[1] = winSession("carol", "3", "console", "disconnected")
	restarted := typeTestCollector(t, path, d)
	restarted.refreshSessions(time.Now())
	if got := typesByUser(t, restarted); got["bob"] != "console" || got["carol"] != "rdp" {
		t.Fatalf("after a restart = %v", got)
	}
}

func TestRememberedTypesDoNotSurviveAReboot(t *testing.T) {
	path := usedStateFile(t)
	d := &listDetector{sessions: []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active")}}
	typeTestCollector(t, path, d).refreshSessions(time.Now())

	// Same user, same id, at the console this time.
	d.sessions = []sessionbroker.DetectedSession{winSession("bob", "2", "console", "active")}
	c := typeTestCollector(t, path, d)
	c.types.bootTime = func() (uint64, error) { return testBoot + 3600, nil }
	c.refreshSessions(time.Now())
	if got := typesByUser(t, c); got["bob"] != "console" {
		t.Fatalf("after a reboot = %v, want console", got)
	}
}

func TestUnusableStateFileReadsAsFirstStart(t *testing.T) {
	for name, content := range map[string]string{
		"not json":     "{",
		"unknown word": `{"bootTime":1800000000,"types":{"bob::2":"telnet"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "session_types.json")
			if err := os.WriteFile(path, []byte(content), 0600); err != nil {
				t.Fatal(err)
			}
			d := &listDetector{sessions: []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active")}}
			c := typeTestCollector(t, path, d)
			c.refreshSessions(time.Now())
			if got := typesByUser(t, c); got["bob"] != "console" {
				t.Fatalf("got %v, want console", got)
			}
		})
	}
}

// A state file that cannot be written must cost nothing but the memory across
// a restart.
func TestSessionTypesWorkWithoutAWritableFile(t *testing.T) {
	blocker := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(blocker, nil, 0600); err != nil {
		t.Fatal(err)
	}
	d := &listDetector{sessions: []sessionbroker.DetectedSession{servicesSession}}
	c := typeTestCollector(t, filepath.Join(blocker, "session_types.json"), d)
	c.refreshSessions(time.Now())
	d.sessions = append(d.sessions, winSession("bob", "2", "rdp", "active"))
	c.refreshSessions(time.Now())
	d.sessions[1] = winSession("bob", "2", "console", "disconnected")
	c.refreshSessions(time.Now())
	if got := typesByUser(t, c); got["bob"] != "rdp" {
		t.Fatalf("got %v, want rdp", got)
	}
}

// The watcher's events carry no protocol: a login has Display "windows", a
// logout has nothing.
func TestWindowsSessionEventsCarryTheType(t *testing.T) {
	d := &listDetector{}
	c := typeTestCollector(t, usedStateFile(t), d)
	c.refreshSessions(time.Now())

	d.sessions = []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active")}
	c.applyEvent(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogin, Username: "bob", Session: "2", Display: "windows"}, time.Now())
	c.refreshSessions(time.Now())
	if len(c.sessions) != 1 || typesByUser(t, c)["bob"] != "rdp" {
		t.Fatalf("sessions = %+v", c.sessions)
	}

	// The five-minute list can see the session gone before the watcher does.
	d.sessions = []sessionbroker.DetectedSession{servicesSession}
	c.refreshSessions(time.Now())
	c.applyEvent(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogout, Username: "bob", Session: "2"}, time.Now())

	events := c.DrainEvents(0)
	if len(events) != 2 || events[0].SessionType != "rdp" || events[1].SessionType != "rdp" {
		t.Fatalf("events = %+v", events)
	}

	// The id is free once a list without the session has come: the next
	// session under it is read anew.
	c.refreshSessions(time.Now())
	d.sessions = []sessionbroker.DetectedSession{winSession("bob", "2", "console", "active")}
	c.refreshSessions(time.Now())
	if got := typesByUser(t, c); got["bob"] != "console" {
		t.Fatalf("new session under the same id = %v, want console", got)
	}
}

func TestWindowsLoginEventWithUnreadableListStaysConsole(t *testing.T) {
	d := &listDetector{}
	c := typeTestCollector(t, usedStateFile(t), d)
	c.refreshSessions(time.Now())
	d.err = errors.New("WTSEnumerateSessions failed")
	c.applyEvent(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogin, Username: "bob", Session: "2", Display: "windows"}, time.Now())
	if got := typesByUser(t, c); got["bob"] != "console" {
		t.Fatalf("got %v, want console", got)
	}
}

// Until the first list after the update, an event cannot tell a new session
// from one that the older agent reported.
func TestLoginEventBeforeTheFirstListStaysConsole(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session_types.json")
	d := &listDetector{err: errors.New("WTSEnumerateSessions failed")}
	c := typeTestCollector(t, path, d)
	c.refreshSessions(time.Now())

	d.err = nil
	d.sessions = []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active"), winSession("carol", "3", "rdp", "active")}
	c.applyEvent(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogin, Username: "bob", Session: "2", Display: "windows"}, time.Now())
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("file written before the open sessions were adopted: %v", err)
	}
	c.refreshSessions(time.Now())
	if got := typesByUser(t, c); got["bob"] != "console" || got["carol"] != "console" {
		t.Fatalf("got %v, want console for both", got)
	}
}

// A session can be missing from one of the watcher's lists (the detector
// leaves out sessions in a passing state) and be back in the next.
func TestTypeSurvivesOneMissedList(t *testing.T) {
	d := &listDetector{sessions: []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active")}}
	c := typeTestCollector(t, usedStateFile(t), d)
	c.refreshSessions(time.Now())

	d.sessions[0] = winSession("bob", "2", "console", "disconnected")
	c.applyEvent(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogout, Username: "bob", Session: "2"}, time.Now())
	c.applyEvent(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogin, Username: "bob", Session: "2", Display: "windows"}, time.Now())
	c.refreshSessions(time.Now())
	if got := typesByUser(t, c); got["bob"] != "rdp" {
		t.Fatalf("got %v, want rdp", got)
	}
}

// The boot time is computed from the clock, so a corrected clock moves it.
// The agent that sees this happen knows that it is still the same boot.
func TestCorrectedClockIsNoReboot(t *testing.T) {
	path := usedStateFile(t)
	d := &listDetector{sessions: []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active")}}
	c := typeTestCollector(t, path, d)
	c.refreshSessions(time.Now())

	corrected := func() (uint64, error) { return testBoot + 7200, nil }
	c.types.bootTime = corrected
	d.sessions[0] = winSession("bob", "2", "console", "disconnected")
	c.refreshSessions(time.Now())

	restarted := typeTestCollector(t, path, d)
	restarted.types.bootTime = corrected
	restarted.refreshSessions(time.Now())
	if got := typesByUser(t, restarted); got["bob"] != "rdp" {
		t.Fatalf("got %v, want rdp", got)
	}
}

func TestFailedSaveIsTriedAgain(t *testing.T) {
	path := usedStateFile(t)
	d := &listDetector{sessions: []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active")}}
	c := typeTestCollector(t, path, d)
	// A folder in the place of the temporary file makes the write fail.
	if err := os.Mkdir(path+".tmp", 0700); err != nil {
		t.Fatal(err)
	}
	c.refreshSessions(time.Now())
	if err := os.Remove(path + ".tmp"); err != nil {
		t.Fatal(err)
	}
	c.refreshSessions(time.Now())
	stored, err := readSessionTypeFile(path)
	if err != nil || stored.Types["bob::2"] != "rdp" {
		t.Fatalf("stored = %+v, err = %v", stored, err)
	}
}

func TestUnknownBootTimeKeepsConsoleAndTheFile(t *testing.T) {
	path := usedStateFile(t)
	before, _ := os.ReadFile(path)
	d := &listDetector{sessions: []sessionbroker.DetectedSession{winSession("bob", "2", "rdp", "active")}}
	c := typeTestCollector(t, path, d)
	c.types.bootTime = func() (uint64, error) { return 0, errors.New("no uptime") }
	c.refreshSessions(time.Now())
	if got := typesByUser(t, c); got["bob"] != "console" {
		t.Fatalf("got %v, want console", got)
	}
	if after, _ := os.ReadFile(path); string(after) != string(before) {
		t.Fatalf("file = %s", after)
	}
}

// Linux lists sessions by running loginctl, so an event there must not ask
// again, and nothing is remembered or written.
func TestOtherSystemsAskAndStoreNothing(t *testing.T) {
	d := &listDetector{sessions: []sessionbroker.DetectedSession{
		{Username: "carol", Session: "c1", IsRemote: true, State: "active"},
	}}
	path := filepath.Join(t.TempDir(), "session_types.json")
	c := typeTestCollector(t, path, d)
	c.refreshSessions(time.Now())
	calls := d.calls
	c.applyEvent(sessionbroker.SessionEvent{Type: sessionbroker.SessionLogin, Username: "dave", Session: "c2", IsRemote: true}, time.Now())
	if d.calls != calls {
		t.Fatal("a login event listed the sessions again")
	}
	if got := typesByUser(t, c); got["carol"] != "ssh" || got["dave"] != "ssh" {
		t.Fatalf("got %v", got)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("state file written: %v", err)
	}
}
