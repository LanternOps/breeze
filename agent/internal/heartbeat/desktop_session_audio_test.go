package heartbeat

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
	"github.com/breeze-rmm/agent/internal/websocket"
)

const (
	soundSegmentA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	soundSegmentB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

// The start payload and the helper's request go through two decoders. Both
// allow sound only for an explicit true, and neither lets the sound value touch
// the clipboard.
func TestSoundPolicyInBothDecoders(t *testing.T) {
	if (desktop.SessionPolicy{}).AudioHostToViewer || desktop.DefaultSessionPolicy().AudioHostToViewer {
		t.Fatal("sound must be off by default")
	}
	for _, tc := range []struct {
		name  string
		value string // JSON of hostToViewer, "" = missing
		want  bool
	}{
		{"true", "true", true},
		{"false", "false", false},
		{"missing", "", false},
		{"null", "null", false},
		{"a string", `"true"`, false},
		{"a number", "1", false},
		{"an object", "{}", false},
		{"a list", "[true]", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payload, request := `{"audio":{}}`, `{"sessionId":"s"}`
			if tc.value != "" {
				payload = `{"audio":{"hostToViewer":` + tc.value + `}}`
				request = `{"sessionId":"s","audioHostToViewer":` + tc.value + `}`
			}
			var fromServer map[string]any
			if err := json.Unmarshal([]byte(payload), &fromServer); err != nil {
				t.Fatal(err)
			}
			policy := parseDesktopSessionPolicy(fromServer)
			if policy.AudioHostToViewer != tc.want || !policy.ClipboardHostToViewer {
				t.Errorf("start payload: %+v, want sound %v", policy, tc.want)
			}
			// The helper refuses a request that it cannot decode as a whole.
			var fromService ipc.DesktopStartRequest
			allowed := json.Unmarshal([]byte(request), &fromService) == nil && desktop.ResolveSessionPolicyFromIPC(fromService).AudioHostToViewer
			if allowed != tc.want {
				t.Errorf("helper request: sound %v, want %v", allowed, tc.want)
			}
		})
	}
	for _, block := range []any{nil, true, "true", []any{true}} {
		if parseDesktopSessionPolicy(map[string]any{"audio": block}).AudioHostToViewer {
			t.Errorf("an audio block %v allowed sound", block)
		}
	}
	if parseDesktopSessionPolicy(map[string]any{}).AudioHostToViewer {
		t.Error("a payload without an audio block allowed sound")
	}
}

func TestStartDesktopViaHelperPassesTheSoundPolicy(t *testing.T) {
	for _, allowed := range []bool{true, false} {
		helper := newConsentHelper(t, []string{"desktop"})
		h := &Heartbeat{helperFinder: func(string) *sessionbroker.Session { return helper.session }}
		policy := desktop.DefaultSessionPolicy()
		policy.AudioHostToViewer = allowed
		done := make(chan struct{})
		go func() {
			defer close(done)
			h.startDesktopViaHelper("desk-sound", "offer", nil, 0, policy, map[string]any{})
		}()
		env := helper.recv(t)
		if env == nil {
			t.Fatal("no request")
		}
		var req ipc.DesktopStartRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			t.Fatal(err)
		}
		if req.AudioHostToViewer == nil || *req.AudioHostToViewer != allowed {
			t.Errorf("the request says %v, want %v", req.AudioHostToViewer, allowed)
		}
		payload, _ := json.Marshal(ipc.DesktopStartResponse{SessionID: req.SessionID, Answer: "ok"})
		if err := helper.client.Send(&ipc.Envelope{ID: env.ID, Type: ipc.TypeDesktopStart, Payload: payload}); err != nil {
			t.Fatal(err)
		}
		<-done
	}
}

// soundLog records the reports of a sessionSound as "n:on" / "n:off".
type soundLog struct {
	sound sessionSound
	got   []string
}

func (l *soundLog) send(_, segmentID string, n int, enabled bool) {
	entry := fmt.Sprintf("%d:off", n)
	if enabled {
		entry = fmt.Sprintf("%d:on", n)
	}
	if segmentID != soundSegmentA {
		entry = segmentID[:1] + entry
	}
	l.got = append(l.got, entry)
}

func (l *soundLog) set(on bool) {
	l.sound.record(soundKey{"s", "h"}, ipc.SessionAudio{SegmentID: soundSegmentA, Enabled: on}, l.send)
}

func (l *soundLog) end() {
	l.sound.record(soundKey{"s", "h"}, ipc.SessionAudio{SegmentID: soundSegmentA, Ended: true}, l.send)
}

func (l *soundLog) want(t *testing.T, when, want string) {
	t.Helper()
	synctest.Wait()
	l.sound.mu.Lock()
	defer l.sound.mu.Unlock()
	if got := strings.Join(l.got, " "); got != want {
		t.Fatalf("%s: reported %q, want %q", when, got, want)
	}
}

func TestSoundReportsEachChangeOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := &soundLog{}
		l.set(false)
		l.want(t, "off before any on", "")
		l.set(true)
		l.set(true)
		l.want(t, "on", "1:on")
		time.Sleep(2 * time.Second)
		l.set(false)
		l.want(t, "off", "1:on 2:off")
		time.Sleep(2 * time.Second)
		l.set(true)
		time.Sleep(2 * time.Second)
		l.end()
		l.want(t, "the end with the sound on", "1:on 2:off 3:on 4:off")
		l.end()
		l.want(t, "a second end", "1:on 2:off 3:on 4:off")
		if l.sound.anyOn() || len(l.sound.segments) != 0 {
			t.Fatal("the session is still known")
		}
	})
}

func TestSoundChangesWithinASecondArePutTogether(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := &soundLog{}
		l.set(true)
		l.set(false)
		l.want(t, "at once", "1:on")
		time.Sleep(999 * time.Millisecond)
		l.want(t, "before the second is over", "1:on")
		time.Sleep(time.Millisecond)
		l.want(t, "after it", "1:on 2:off")

		// It was on in between: that is never lost.
		l.set(true)
		time.Sleep(100 * time.Millisecond)
		l.set(false)
		time.Sleep(2 * time.Second)
		l.want(t, "a short on", "1:on 2:off 3:on 4:off")

		time.Sleep(2 * time.Second)
		l.set(true)
		l.set(false)
		l.set(true)
		time.Sleep(2 * time.Second)
		l.want(t, "off and on again", "1:on 2:off 3:on 4:off 5:on")

		// The end does not wait.
		l.set(false)
		l.set(true)
		l.end()
		l.want(t, "the end", "1:on 2:off 3:on 4:off 5:on 6:off 7:on 8:off")
		time.Sleep(5 * time.Second)
		l.want(t, "nothing after it", "1:on 2:off 3:on 4:off 5:on 6:off 7:on 8:off")
	})
}

func TestSoundReportsAreLimitedAndTheLastStateGetsOut(t *testing.T) {
	for _, last := range []bool{true, false} {
		synctest.Test(t, func(t *testing.T) {
			l := &soundLog{}
			for range 200 {
				l.set(true)
				time.Sleep(2 * time.Second)
				l.set(false)
				time.Sleep(2 * time.Second)
			}
			if last {
				l.set(true)
			}
			l.set(true)
			l.set(false)
			l.set(last)
			time.Sleep(2 * time.Second)
			if len(l.got) != 59 || l.got[58] != "59:on" {
				t.Fatalf("%d reports before the end, the last one %s", len(l.got), l.got[len(l.got)-1])
			}
			l.end()
			if len(l.got) != 60 || l.got[59] != "60:off" {
				t.Fatalf("%d reports, the last one %s", len(l.got), l.got[len(l.got)-1])
			}
		})
	}
}

// A new Session object of the same desktop session (a reconnect), and a helper
// that is gone: what was on is reported off.
func TestSoundEndsWithItsSegmentOrItsHelper(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := &soundLog{}
		l.set(true)
		l.sound.record(soundKey{"s", "h"}, ipc.SessionAudio{SegmentID: soundSegmentB, Enabled: true}, l.send)
		l.want(t, "a new segment", "1:on 2:off b1:on")
		l.sound.record(soundKey{"s", "other"}, ipc.SessionAudio{SegmentID: soundSegmentA, Enabled: true}, l.send)
		l.want(t, "another helper", "1:on 2:off b1:on 1:on")
		l.sound.endHelper("h", l.send)
		l.want(t, "the helper is gone", "1:on 2:off b1:on 1:on b2:off")
		if !l.sound.anyOn() {
			t.Fatal("the other helper still sends sound")
		}
		l.sound.endHelper("other", l.send)
		if l.sound.anyOn() {
			t.Fatal("nobody sends sound")
		}
	})
}

// recordSoundResults records what goes to the API.
func recordSoundResults(t *testing.T) func() []websocket.CommandResult {
	t.Helper()
	var mu sync.Mutex
	var got []websocket.CommandResult
	old := sendSessionAudioResult
	sendSessionAudioResult = func(_ *Heartbeat, r websocket.CommandResult) error {
		mu.Lock()
		defer mu.Unlock()
		got = append(got, r)
		return nil
	}
	t.Cleanup(func() { sendSessionAudioResult = old })
	return func() []websocket.CommandResult {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(got)
	}
}

func TestSoundReportOnTheWire(t *testing.T) {
	results := recordSoundResults(t)
	h := &Heartbeat{}
	const session = "6f1c2d9e-0a4b-4c3d-9e8f-123456789abc"
	h.recordSessionAudio(session, "", ipc.SessionAudio{SegmentID: soundSegmentA, Enabled: true})
	h.recordSessionAudio("bad id!", "", ipc.SessionAudio{SegmentID: soundSegmentA, Enabled: true})
	got := results()
	if len(got) != 1 {
		t.Fatalf("results = %+v", got)
	}
	r := got[0]
	if r.Type != "command_result" || r.Status != "completed" || r.CommandID != "desk-audio-"+session+"-"+soundSegmentA+"-1" {
		t.Fatalf("result = %+v", r)
	}
	// What the API accepts as the id of a desktop result.
	if !regexp.MustCompile(`^desk-[a-zA-Z0-9_-]+$`).MatchString(r.CommandID) || len(r.CommandID) > 256 {
		t.Fatalf("command id %q", r.CommandID)
	}
	raw, _ := json.Marshal(r.Result)
	if want := `{"audio":{"enabled":true,"n":1,"segmentId":"` + soundSegmentA + `"},"event":"session_audio","sessionId":"` + session + `"}`; string(raw) != want {
		t.Fatalf("result = %s, want %s", raw, want)
	}
}

func TestSoundStateIsTakenOnlyFromTheOwningHelper(t *testing.T) {
	results := recordSoundResults(t)
	owner := newConsentHelper(t, []string{"desktop"}).session
	serverConn, clientConn := createTestSocketPair(t)
	t.Cleanup(func() { _ = clientConn.Close() })
	other := sessionbroker.NewSession(ipc.NewConn(serverConn), 1001, "1001", "bob", "quartz", "helper-other", []string{"desktop"})
	h := &Heartbeat{}
	h.rememberDesktopOwner("desk-live", owner.SessionID)
	h.rememberDesktopOwner("desk-ended", owner.SessionID)
	h.forgetDesktopOwner("desk-ended")

	send := func(from *sessionbroker.Session, sessionID, segment string, ended bool) {
		payload, _ := json.Marshal(ipc.DesktopSessionAudioNotice{SessionID: sessionID, Audio: ipc.SessionAudio{SegmentID: segment, Enabled: !ended, Ended: ended}})
		h.handleUserHelperMessage(from, &ipc.Envelope{ID: "n", Type: ipc.TypeDesktopSessionAudio, Payload: payload})
	}
	h.handleUserHelperMessage(owner, &ipc.Envelope{ID: "n", Type: ipc.TypeDesktopSessionAudio, Payload: json.RawMessage(`{"sessionId":1}`)})
	send(other, "desk-live", soundSegmentA, false)
	send(owner, "bad id!", soundSegmentA, false)
	send(owner, "desk-live", "not hex", false)
	send(owner, "desk-unknown", soundSegmentA, false)
	if got := results(); len(got) != 0 || h.sound.anyOn() {
		t.Fatalf("accepted %+v", got)
	}
	send(owner, "desk-live", soundSegmentA, false)
	send(owner, "desk-ended", soundSegmentB, false)
	send(owner, "desk-ended", soundSegmentB, true)
	if got := results(); len(got) != 3 || !h.sound.anyOn() {
		t.Fatalf("results = %+v", got)
	}
	// The clipboard summary of the same teardown comes later and is still due.
	if !h.desktopOwnerMatches("desk-ended", owner.SessionID) {
		t.Fatal("the sound state used up the ended owner")
	}
}

// Whichever comes first, the close of a helper or its last message, its sound
// does not stay on.
func TestAClosedHelperSendsNoSound(t *testing.T) {
	for _, closeFirst := range []bool{true, false} {
		results := recordSoundResults(t)
		helper := newConsentHelper(t, []string{"desktop"}).session
		h := &Heartbeat{}
		h.principalTokens = h.newHeartbeatPrincipalTokens()
		h.rememberDesktopOwner("desk-live", helper.SessionID)
		payload, _ := json.Marshal(ipc.DesktopSessionAudioNotice{SessionID: "desk-live", Audio: ipc.SessionAudio{SegmentID: soundSegmentA, Enabled: true}})
		on := func() {
			h.handleUserHelperMessage(helper, &ipc.Envelope{ID: "n", Type: ipc.TypeDesktopSessionAudio, Payload: payload})
		}
		if !closeFirst {
			on()
			if !h.sound.anyOn() {
				t.Fatal("the sound is not on")
			}
		}
		_ = helper.Close()
		h.helperConnectionClosed(helper)
		if closeFirst {
			on()
		}
		if got := results(); h.sound.anyOn() || len(got) != 2 {
			t.Fatalf("close first %v: on %v, results %+v", closeFirst, h.sound.anyOn(), got)
		}
	}
}

// The broker of a real heartbeat ends the sound of a helper it dropped.
func TestTheBrokerEndsTheSoundOfAHelperItDropped(t *testing.T) {
	recordSoundResults(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	h := newFullHeartbeat(t, &config.Config{
		AgentID: "agent-1", ServerURL: "http://127.0.0.1:1", AuthToken: "t",
		UserHelperEnabled: true, IPCSocketPath: filepath.Join(home, "ipc.sock"),
	}, "test", nil, nil)
	helper := newConsentHelper(t, []string{"desktop"}).session
	h.rememberDesktopOwner("desk-live", helper.SessionID)
	payload, _ := json.Marshal(ipc.DesktopSessionAudioNotice{SessionID: "desk-live", Audio: ipc.SessionAudio{SegmentID: soundSegmentA, Enabled: true}})
	h.handleUserHelperMessage(helper, &ipc.Envelope{ID: "n", Type: ipc.TypeDesktopSessionAudio, Payload: payload})
	if !h.sound.anyOn() {
		t.Fatal("the sound is not on")
	}
	_ = helper.Close()
	closed, _ := getUnexportedField(t, h.sessionBroker, "onSessionClosed").(sessionbroker.SessionClosedHandler)
	if closed == nil {
		t.Fatal("the broker tells nobody that a helper is gone")
	}
	closed(helper)
	if h.sound.anyOn() {
		t.Fatal("the sound of a helper that is gone is still on")
	}
}

// A Quick Support client hears of the sound through the observer it already
// has, and the heartbeat's own hook keeps running.
func TestSupportViewingObserverIsPokedBySound(t *testing.T) {
	recordSoundResults(t)
	h := &Heartbeat{supportMode: true, desktopMgr: desktop.NewSessionManager()}
	h.wireDirectDesktopHooks()
	var states []bool
	h.SetSupportViewingObserver(func() { states = append(states, h.SupportSoundOn()) })
	h.desktopMgr.OnSessionAudio("s", ipc.SessionAudio{SegmentID: soundSegmentA, Enabled: true})
	h.desktopMgr.OnSessionAudio("s", ipc.SessionAudio{SegmentID: soundSegmentA, Ended: true})
	if len(states) < 2 || !slices.Equal(states[len(states)-2:], []bool{true, false}) {
		t.Fatalf("the observer saw %v", states)
	}
	if (*Heartbeat)(nil).SupportSoundOn() {
		t.Fatal("no heartbeat, no sound")
	}
}
