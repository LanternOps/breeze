package heartbeat

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// These tests drive the Windows session selection on any host. The console is
// session 1: GetConsoleSessionID returns "1" off Windows.

func asWindowsDesktopHost(t *testing.T) {
	t.Helper()
	if sessionbroker.GetConsoleSessionID() != "1" {
		t.Skip("the console session of this host is not 1")
	}
	prevOS, prevRoute, prevExists, prevPoll := desktopHelperHostOS, linuxDesktopRouteHostOS, winSessionStillExistsFn, desktopHelperPollInterval
	desktopHelperHostOS = "windows"
	linuxDesktopRouteHostOS = "windows"
	winSessionStillExistsFn = func(string) bool { return true }
	desktopHelperPollInterval = time.Millisecond
	t.Cleanup(func() {
		desktopHelperHostOS, linuxDesktopRouteHostOS, winSessionStillExistsFn, desktopHelperPollInterval = prevOS, prevRoute, prevExists, prevPoll
	})
}

func captureHelper(winSession string, canCapture bool) *sessionbroker.Session {
	s := sessionbroker.NewSession(nil, 0, "S-1-5-18", "SYSTEM", "windows", "helper-"+winSession, []string{"desktop"})
	s.WinSessionID = winSession
	s.HelperRole = ipc.HelperRoleSystem
	s.Capabilities = &ipc.Capabilities{CanCapture: canCapture}
	return s
}

func disconnectedSet(ids ...string) func(string) bool {
	return func(w string) bool {
		return slices.Contains(ids, w)
	}
}

// TestDesktopSessionChoiceByConnectState is the selection table of #2160.
func TestDesktopSessionChoiceByConnectState(t *testing.T) {
	for _, tc := range []struct {
		name         string
		helpers      []string // sessions with a capture-capable helper
		blindConsole bool     // console helper connected, cannot capture
		disconnected []string // what Windows says
		target       string
		targetGone   bool
		want         string // "" = no helper
	}{
		{name: "console with a person or at the sign-in screen", helpers: []string{"1"}, want: "1"},
		{name: "one RDP session connected, no console helper", helpers: []string{"2"}, want: "2"},
		{name: "RDP disconnected, console at sign-in", helpers: []string{"1", "2"}, disconnected: []string{"2"}, want: "1"},
		{name: "RDP disconnected, no console helper", helpers: []string{"2"}, disconnected: []string{"2"}, want: "2"},
		{name: "RDP disconnected, console helper cannot capture", helpers: []string{"2"}, blindConsole: true, disconnected: []string{"2"}, want: "2"},
		{name: "console session itself disconnected", helpers: []string{"1"}, disconnected: []string{"1"}, want: "1"},
		{name: "console and RDP both disconnected", helpers: []string{"1", "2"}, disconnected: []string{"1", "2"}, want: "1"},
		{name: "session 4 connected", helpers: []string{"4"}, want: "4"},
		{name: "chosen session connected", helpers: []string{"1", "2"}, target: "2", want: "2"},
		{name: "chosen session 4 connected", helpers: []string{"1", "4"}, target: "4", want: "4"},
		{name: "chosen session disconnected", helpers: []string{"1", "2"}, disconnected: []string{"2"}, target: "2", want: ""},
		{name: "chosen session gone, only a disconnected one left", helpers: []string{"2"}, disconnected: []string{"2"}, target: "9", targetGone: true, want: "2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			asWindowsDesktopHost(t)
			winSessionStillExistsFn = func(string) bool { return !tc.targetGone }
			var sessions []*sessionbroker.Session
			for _, w := range tc.helpers {
				sessions = append(sessions, captureHelper(w, true))
			}
			if tc.blindConsole {
				sessions = append(sessions, captureHelper("1", false))
			}
			broker := newTestBrokerWithSessions(t, sessions...)
			broker.SetSessionDisconnectedFunc(disconnectedSet(tc.disconnected...))
			h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error { return nil }}
			got := ""
			if s := h.findOrSpawnHelper(tc.target); s != nil {
				got = s.WinSessionID
			}
			if got != tc.want {
				t.Errorf("picked session %q, want %q", got, tc.want)
			}
		})
	}
}

// With one session connected and one not, the connected one must win every
// time: the pick iterates a map, so a wrong read shows up only sometimes.
func TestDesktopStartPrefersConnectedOverDisconnected(t *testing.T) {
	asWindowsDesktopHost(t)
	for range 15 {
		dead, live := captureHelper("2", true), captureHelper("3", true)
		dead.LastSeen = live.LastSeen.Add(time.Minute) // the one a wrong read picks
		broker := newTestBrokerWithSessions(t, dead, live)
		broker.SetSessionDisconnectedFunc(disconnectedSet("2"))
		h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error { return nil }}
		if got := h.findOrSpawnHelper(""); got != live {
			t.Fatal("did not pick the connected session 3")
		}
	}
}

// An untargeted start gives the console's helper a short time to connect
// before it settles for a disconnected session, and asks for one spawn only.
func TestDesktopStartWaitsBrieflyForConsoleBeforeDisconnected(t *testing.T) {
	asWindowsDesktopHost(t)
	console, rdp := captureHelper("1", false), captureHelper("2", true)
	broker := newTestBrokerWithSessions(t, console, rdp)
	broker.SetSessionDisconnectedFunc(disconnectedSet("2"))
	spawns := 0
	h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error {
		spawns++
		console.SetCapabilities(&ipc.Capabilities{CanCapture: true}) // it arrives
		return nil
	}}
	if got := h.findOrSpawnHelper(""); got != console {
		t.Fatal("did not pick the console helper that just connected")
	}
	if spawns != 1 {
		t.Fatalf("spawn asked %d times, want 1", spawns)
	}
}

// The viewer stops waiting for an answer after 15 s, so the fallback must come
// well before the full wait for a helper is over.
func TestDisconnectedFallbackComesBeforeTheFullWait(t *testing.T) {
	asWindowsDesktopHost(t)
	desktopHelperPollInterval = 5 * time.Millisecond
	broker := newTestBrokerWithSessions(t, captureHelper("2", true))
	reads := 0
	broker.SetSessionDisconnectedFunc(func(string) bool { reads++; return true })
	h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error { return nil }}
	start := time.Now()
	if got := h.findOrSpawnHelper(""); got == nil {
		t.Fatal("no helper, want the disconnected session as last resort")
	}
	if waited := time.Since(start); waited < 100*time.Millisecond {
		t.Fatalf("fell back after %v: the console got no time to connect", waited)
	}
	// The full wait is 100 polls, each of which reads the state at least once.
	if reads >= 100 {
		t.Fatalf("read the state %d times: fell back only after the full wait", reads)
	}
}

func startDesktopFor(h *Heartbeat, payload map[string]any) (string, string) {
	res := h.startDesktopViaHelper("desktop-disconnected", "offer", nil, 0, desktop.SessionPolicy{}, payload)
	return res.Status, res.Error
}

// A chosen session that is disconnected fails without a spawn or a wait, and
// the reason names the session and the cause.
func TestDesktopStartOnChosenDisconnectedSessionFailsAtOnce(t *testing.T) {
	asWindowsDesktopHost(t)
	desktopHelperPollInterval = time.Hour // any wait hangs the test
	for _, helpers := range [][]*sessionbroker.Session{
		{captureHelper("1", true), captureHelper("3", true)},
		{captureHelper("1", true)}, // its helper is already gone
	} {
		broker := newTestBrokerWithSessions(t, helpers...)
		broker.SetSessionDisconnectedFunc(disconnectedSet("3"))
		h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error {
			t.Error("must not ask for a helper in a disconnected session")
			return nil
		}}
		status, msg := startDesktopFor(h, map[string]any{"targetSessionId": float64(3)})
		if status != "failed" || !strings.Contains(msg, "Windows session 3: it is disconnected") {
			t.Fatalf("status %q, error %q; want failed with the disconnected reason", status, msg)
		}
	}
}

// Nothing to capture anywhere: the start ends with the existing reason after
// one spawn request.
func TestDesktopStartWithNoHelperFailsWithReason(t *testing.T) {
	asWindowsDesktopHost(t)
	broker := newTestBrokerWithSessions(t)
	broker.SetSessionDisconnectedFunc(disconnectedSet("2"))
	spawns := 0
	h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error { spawns++; return nil }}
	status, msg := startDesktopFor(h, map[string]any{})
	if status != "failed" || !strings.Contains(msg, "no capable helper available after spawn attempt") {
		t.Fatalf("status %q, error %q", status, msg)
	}
	if spawns != 1 {
		t.Fatalf("spawn asked %d times, want 1", spawns)
	}
}

// On-demand hosts never start a capture helper in a disconnected session, so
// waiting for one could only end in the 95 s readiness timeout.
func TestOnDemandDesktopStartOnDisconnectedSessionFailsAtOnce(t *testing.T) {
	broker := newTestBrokerWithSessions(t)
	broker.SetSessionDisconnectedFunc(disconnectedSet("3"))
	f := &fakeLifecycle{mode: "on-demand"}
	h := &Heartbeat{sessionBroker: broker, helperLifecycle: f}
	hold, failure := h.acquireDesktopLeases("desktop-disconnected", 3, false)
	if failure != nil {
		t.Fatalf("acquire: %+v", failure)
	}
	res := h.startDesktopOnDemand("desktop-disconnected", "3", ipc.DesktopStartRequest{SessionID: "desktop-disconnected"}, desktopStartFenceInput{}, hold)
	if res.Status != "failed" || !strings.Contains(res.Error, "Windows session 3: it is disconnected") {
		t.Fatalf("status %q, error %q; want failed with the disconnected reason", res.Status, res.Error)
	}
	_, released, _, _ := f.snapshot()
	if waited := f.waited; len(waited) != 0 {
		t.Fatalf("waited for a helper that cannot start: %+v", waited)
	}
	if len(released) != 1 {
		t.Fatalf("lease not released: %+v", released)
	}
}

// A start without a target gets the console session on an on-demand host. While
// a helper is still connected there it is used, whatever the connect state.
func TestOnDemandDesktopStartKeepsAConnectedConsoleHelper(t *testing.T) {
	broker := newTestBrokerWithSessions(t)
	broker.SetConsoleSessionIDFunc(func() string { return "3" })
	broker.SetSessionDisconnectedFunc(disconnectedSet("3"))
	key := sessionbroker.HelperKey{WindowsSessionID: 3, Role: ipc.HelperRoleSystem}
	setUnexportedField(t, broker, "helperByKey", map[sessionbroker.HelperKey]*sessionbroker.Session{key: captureHelper("3", true)})
	f := &fakeLifecycle{mode: "on-demand"}
	h := &Heartbeat{sessionBroker: broker, helperLifecycle: f}
	h.startDesktopOnDemand("desktop-console", "3", ipc.DesktopStartRequest{SessionID: "desktop-console"}, desktopStartFenceInput{}, nil)
	if waited := f.waited; len(waited) != 1 || waited[0] != key {
		t.Fatalf("waited = %+v, want the console's helper to be asked for", waited)
	}
}

// Screenshots and computer control look the helper up for every action. Once
// the wait has ended in a disconnected session, their next lookups must not wait
// again, but a connected session still wins as soon as it has a helper.
func TestDisconnectedFallbackIsNotWaitedForTwice(t *testing.T) {
	asWindowsDesktopHost(t)
	console, rdp := captureHelper("1", false), captureHelper("2", true)
	broker := newTestBrokerWithSessions(t, console, rdp)
	broker.SetSessionDisconnectedFunc(disconnectedSet("2"))
	spawns := 0
	h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error { spawns++; return nil }}
	for i := range 3 {
		if got := h.findOrSpawnToolHelper(); got != rdp {
			t.Fatalf("lookup %d did not return the disconnected session", i+1)
		}
	}
	if spawns != 1 {
		t.Fatalf("waited %d times, want once", spawns)
	}
	console.SetCapabilities(&ipc.Capabilities{CanCapture: true})
	if got := h.findOrSpawnToolHelper(); got != console {
		t.Fatal("the console helper must win as soon as it can capture")
	}
}

// A remote desktop start never uses that memory: a person who has connected
// again since the last fallback has a helper that is still starting, and the
// start must give it its time.
func TestDesktopStartWaitsAgainAfterARecentFallback(t *testing.T) {
	asWindowsDesktopHost(t)
	console, rdp := captureHelper("1", false), captureHelper("2", true)
	broker := newTestBrokerWithSessions(t, console, rdp)
	broker.SetSessionDisconnectedFunc(disconnectedSet("2"))
	spawns := 0
	h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error {
		spawns++
		if spawns == 2 {
			console.SetCapabilities(&ipc.Capabilities{CanCapture: true}) // it arrives
		}
		return nil
	}}
	if got := h.findOrSpawnToolHelper(); got != rdp {
		t.Fatal("setup: the screenshot did not fall back to the disconnected session")
	}
	if got := h.findOrSpawnHelper(""); got != console {
		t.Fatal("the start took the disconnected session at once, want the console helper that was still starting")
	}
}

// The session list is capped and leaves out entries it cannot read, so a
// disconnected session can be missing from it. Its state still reads, so it
// exists: another person's helper must not stand in for it.
func TestChosenDisconnectedSessionMissingFromTheListIsNotSubstituted(t *testing.T) {
	asWindowsDesktopHost(t)
	winSessionStillExistsFn = func(string) bool { return false }
	for name, helpers := range map[string][]*sessionbroker.Session{
		"its helper is gone":            {captureHelper("1", true), captureHelper("2", true)},
		"its helper is still connected": {captureHelper("1", true), captureHelper("3", true)},
	} {
		t.Run(name, func(t *testing.T) {
			broker := newTestBrokerWithSessions(t, helpers...)
			broker.SetSessionDisconnectedFunc(disconnectedSet("3"))
			h := &Heartbeat{sessionBroker: broker, spawnHelper: func(string) error { return nil }}
			for _, allow := range []bool{false, true} {
				if got := h.findActiveHelper("3", allow); got != nil {
					t.Fatalf("allowDisconnected=%v: session %s stands in for the chosen session 3", allow, got.WinSessionID)
				}
			}
			if got := h.findOrSpawnHelper("3"); got != nil {
				t.Fatalf("session %s stands in for the chosen session 3", got.WinSessionID)
			}
			status, msg := startDesktopFor(h, map[string]any{"targetSessionId": float64(3)})
			if status != "failed" || !strings.Contains(msg, "Windows session 3: it is disconnected") {
				t.Fatalf("status %q, error %q; want failed with the disconnected reason", status, msg)
			}
		})
	}
}

// A chosen disconnected session is refused before the start leases a helper or
// asks anybody: the reason is the disconnected session, not a denied consent.
func TestHandleStartDesktopRefusesChosenDisconnectedSessionFirst(t *testing.T) {
	for _, mode := range []string{"always-on", "on-demand"} {
		for _, prompted := range []bool{true, false} {
			for _, target := range []string{"2", "1"} { // 1 is the console
				t.Run(fmt.Sprintf("%s/prompt=%v/session %s", mode, prompted, target), func(t *testing.T) {
					asWindowsDesktopHost(t)
					withConsentSeams(t, occupancyOccupied, true)
					c := newConsentTestHelper(t, "helper-consent-refused", []string{ipc.ScopeConsentUI}, ipc.ConsentProtocolVersion)
					c.session.WinSessionID = target
					asked := make(chan string, 1)
					go func() {
						_ = c.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
						if env, err := c.conn.Recv(); err == nil {
							asked <- env.Type
						}
					}()
					broker := newTestBrokerWithSessions(t, c.session)
					broker.SetSessionDisconnectedFunc(disconnectedSet(target))
					f := &fakeLifecycle{mode: mode}
					h := &Heartbeat{
						isService:       true,
						sessionBroker:   broker,
						helperLifecycle: f,
						desktopMgr:      desktop.NewSessionManager(),
						helperFinder: func(string) *sessionbroker.Session {
							t.Error("must not look for a helper")
							return nil
						},
					}
					if mode == "on-demand" {
						// A connected helper exempts only a start without a target.
						n, _ := strconv.Atoi(target)
						key := sessionbroker.HelperKey{WindowsSessionID: uint32(n), Role: ipc.HelperRoleSystem}
						setUnexportedField(t, broker, "helperByKey", map[sessionbroker.HelperKey]*sessionbroker.Session{key: c.session})
					}
					cmd := startDesktopCmd("sess-refused", consentModePrompt("block", 1000))
					if !prompted {
						delete(cmd.Payload, "prompt")
					}
					n, _ := strconv.Atoi(target)
					cmd.Payload["targetSessionId"] = float64(n)

					res := handleStartDesktop(h, cmd)
					if want := disconnectedTargetError(target).Error(); res.Status != "failed" || res.Error != want {
						t.Fatalf("status %q, error %q, stdout %q; want failed with %q", res.Status, res.Error, res.Stdout, want)
					}
					select {
					case typ := <-asked:
						t.Fatalf("the user was sent %q", typ)
					case <-time.After(20 * time.Millisecond):
					}
					if acquired, _, waited, _ := f.snapshot(); len(acquired) != 0 || len(waited) != 0 {
						t.Fatalf("leased %v and waited for %v before the refusal", acquired, waited)
					}
					h.mu.Lock()
					defer h.mu.Unlock()
					if len(h.desktopTargets) != 0 || len(h.desktopLeases) != 0 {
						t.Fatalf("leftover state: targets %v, leases %v", h.desktopTargets, h.desktopLeases)
					}
				})
			}
		}
	}
}

// Without a target an on-demand start gets the console. Its connected helper is
// used although the session reads as disconnected.
func TestHandleStartDesktopOnDemandUntargetedKeepsTheConsoleHelper(t *testing.T) {
	asWindowsDesktopHost(t)
	const sessionID = "sess-untargeted-console"
	helper, _, closeHelper := recordingDesktopHelper(t, sessionID, "1", "S-1-5-18")
	defer closeHelper()
	broker := newTestBrokerWithSessions(t, helper)
	broker.SetSessionDisconnectedFunc(disconnectedSet("1"))
	key := sessionbroker.HelperKey{WindowsSessionID: 1, Role: ipc.HelperRoleSystem}
	setUnexportedField(t, broker, "helperByKey", map[sessionbroker.HelperKey]*sessionbroker.Session{key: helper})
	h := &Heartbeat{
		isService:     true,
		sessionBroker: broker,
		desktopMgr:    desktop.NewSessionManager(),
		helperLifecycle: &fakeLifecycle{mode: "on-demand", waitResults: map[sessionbroker.HelperKey]sessionbroker.HelperWaitResult{
			key: {Status: sessionbroker.HelperWaitReady, Session: helper},
		}},
	}
	cmd := startDesktopCmd(sessionID, nil)
	delete(cmd.Payload, "prompt")
	if res := handleStartDesktop(h, cmd); res.Status != "completed" {
		t.Fatalf("status %q, error %q; want the start to go through", res.Status, res.Error)
	}
	h.releaseDesktopLeases(sessionID)
}
