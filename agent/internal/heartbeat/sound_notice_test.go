package heartbeat

import (
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

const (
	plainBanner = "Test Tech is connected"
	heardBanner = "Test Tech is connected and can hear this computer"
)

func setSound(h *Heartbeat, sessionID string, on bool) {
	h.recordSessionAudio(sessionID, "", ipc.SessionAudio{SegmentID: soundSegmentA, Enabled: on})
}

func (c *consentHelper) wantBanner(t *testing.T, sessionID, label string) ipc.BannerShowRequest {
	t.Helper()
	env := c.recvWithin(5 * time.Second)
	if env == nil || env.Type != ipc.TypeBannerShow {
		t.Fatalf("expected the banner %q, got %+v", label, env)
	}
	var req ipc.BannerShowRequest
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		t.Fatal(err)
	}
	if req.SessionID != sessionID || req.Label != label {
		t.Fatalf("banner = %+v, want %s %q", req, sessionID, label)
	}
	return req
}

func soundBannerTest(t *testing.T) (*Heartbeat, *consentHelper, *atomic.Pointer[sessionbroker.Session]) {
	t.Helper()
	helper := newConsentHelper(t, []string{ipc.ScopeConsentUI})
	cur := &atomic.Pointer[sessionbroker.Session]{}
	cur.Store(helper.session)
	h := bannerTestHeartbeat(t, cur)
	recordSoundResults(h)
	return h, helper, cur
}

func TestBannerSaysThatTheComputerCanBeHeard(t *testing.T) {
	h, helper, _ := soundBannerTest(t)
	h.sendBannerShow(bannerTestSession, bannerTestPrompt(), "")
	first := helper.wantBanner(t, bannerTestSession, plainBanner)
	time.Sleep(5 * time.Millisecond)

	setSound(h, bannerTestSession, true)
	on := helper.wantBanner(t, bannerTestSession, heardBanner)
	setSound(h, bannerTestSession, false)
	off := helper.wantBanner(t, bannerTestSession, plainBanner)
	if on.StartedAtUnixMs != first.StartedAtUnixMs || off.StartedAtUnixMs != first.StartedAtUnixMs {
		t.Fatalf("the clock was started again: %d, %d, %d", first.StartedAtUnixMs, on.StartedAtUnixMs, off.StartedAtUnixMs)
	}

	// The sound of an ended session does not stay in the text.
	setSound(h, bannerTestSession, true)
	helper.wantBanner(t, bannerTestSession, heardBanner)
	h.recordSessionAudio(bannerTestSession, "", ipc.SessionAudio{SegmentID: soundSegmentA, Ended: true})
	helper.wantBanner(t, bannerTestSession, plainBanner)
	if env := helper.recvWithin(100 * time.Millisecond); env != nil {
		t.Fatalf("one more message: %+v", env)
	}
}

// A session shown while another one is heard starts with the right text, both
// name the sound, and the newest banner is sent last: Breeze Assist draws only
// one.
func TestEveryBannerNamesTheSoundOfAnySession(t *testing.T) {
	h, helper, _ := soundBannerTest(t)
	h.sendBannerShow(bannerTestSession2, bannerTestPrompt(), "")
	helper.wantBanner(t, bannerTestSession2, plainBanner)
	h.sendBannerShow(bannerTestSession, bannerTestPrompt(), "")
	helper.wantBanner(t, bannerTestSession, plainBanner)

	setSound(h, bannerTestSession2, true)
	helper.wantBanner(t, bannerTestSession2, heardBanner)
	helper.wantBanner(t, bannerTestSession, heardBanner)
	setSound(h, bannerTestSession, true)
	setSound(h, bannerTestSession2, false) // one is still on
	if env := helper.recvWithin(100 * time.Millisecond); env != nil {
		t.Fatalf("the text did not change, but got %+v", env)
	}
	h.sendBannerShow(bannerTestSession2, bannerTestPrompt(), "") // a reconnect
	helper.wantBanner(t, bannerTestSession2, heardBanner)
	setSound(h, bannerTestSession, false)
	helper.wantBanner(t, bannerTestSession, plainBanner)
	helper.wantBanner(t, bannerTestSession2, plainBanner)
}

func TestNoBannerNoSoundNotice(t *testing.T) {
	h, helper, _ := soundBannerTest(t)
	setSound(h, bannerTestSession, true)
	h.sweepSessionBanners()
	if env := helper.recvWithin(100 * time.Millisecond); env != nil {
		t.Fatalf("a session without a pill showed %+v", env)
	}
}

func TestAFailedSoundNoticeIsTriedAgain(t *testing.T) {
	for _, by := range []string{"retry", "sweep"} {
		t.Run(by, func(t *testing.T) {
			h, helper, cur := soundBannerTest(t)
			h.sendBannerShow(bannerTestSession, bannerTestPrompt(), "")
			helper.wantBanner(t, bannerTestSession, plainBanner)
			h.bannerHideRetryDelays = []time.Duration{200 * time.Millisecond}
			if by == "sweep" {
				h.bannerHideRetryDelays = []time.Duration{}
			}
			cur.Store(nil)
			_ = helper.session.Close() // it is gone; another one comes
			second := newConsentHelper(t, []string{ipc.ScopeConsentUI})
			setSound(h, bannerTestSession, true)
			time.Sleep(50 * time.Millisecond)
			cur.Store(second.session)
			if by == "sweep" {
				h.sweepSessionBanners()
			}
			second.wantBanner(t, bannerTestSession, heardBanner)
		})
	}
}

func TestBannerSoundSentenceIsWholeWithALongName(t *testing.T) {
	prompt := bannerTestPrompt()
	prompt.TechnicianName = new(strings.Repeat("Ä", 300))
	for _, hearing := range []bool{false, true} {
		want := " is connected"
		if hearing {
			want += " and can hear this computer"
		}
		if got := bannerLabel(prompt, hearing); !strings.HasSuffix(got, want) || len([]rune(got)) != 78 {
			t.Errorf("label = %q", got)
		}
	}
}

// The clickable pill is updated in place: same prompt, no new show, no close.
func TestSessionIndicatorSaysThatTheComputerCanBeHeard(t *testing.T) {
	native := remoteProbe(t, ipc.HelperRoleUser, 501, []string{"notify", ipc.ScopeConsentUIFallback}, []string{"remote.session@1"})
	h := noticeHeartbeat(t, []string{"remote.session"}, native)
	recordSoundResults(h)
	prompt := consentPrompt("block", 30_000)
	prompt.Mode, prompt.ShowIndicator = "notify", true
	t.Cleanup(func() { takeDesktopPrompt(remoteTestSession) })
	h.afterDesktopStart(remoteTestSession, prompt, "")
	presentShow(t, h, native, firstShow(t, native))

	title := func(n int, want string) {
		t.Helper()
		eventually(t, func() bool { return len(envelopesOf(native, ipc.TypePromptUpdate)) >= n }, "a prompt_update")
		var u ipc.PromptUpdate
		_ = json.Unmarshal(envelopesOf(native, ipc.TypePromptUpdate)[n-1].Payload, &u)
		if u.Copy == nil || u.Copy.Title != want {
			t.Fatalf("update %d = %+v, want %q", n, u.Copy, want)
		}
	}
	const plain = "Dana Reyes from Northwind IT is connected"
	setSound(h, remoteTestSession, true)
	title(1, plain+" and can hear this computer")
	setSound(h, remoteTestSession, false)
	title(2, plain)
	if n := promptShows(native); n != 1 {
		t.Fatalf("%d shows", n)
	}
	assertNone(t, native, ipc.TypePromptClose, "the relabel")
	assertNone(t, native, ipc.TypeBannerShow, "the relabel")

	// A pill that is shown again while the sound is on says so at once.
	h.handleConsentSessionEnd(remoteTestSession)
	setSound(h, "another-session", true)
	h.afterDesktopStart(remoteTestSession, prompt, "")
	eventually(t, func() bool { return promptShows(native) == 2 }, "the pill again")
	if s := decodeShow(t, envelopesOf(native, ipc.TypePromptShow)[1]); s.Copy.Title != plain+" and can hear this computer" {
		t.Fatalf("title = %q", s.Copy.Title)
	}
}

// The pill is corrected where it is drawn, also when another helper would be
// chosen by now.
func TestSoundNoticeGoesToTheHelperThatDrawsThePill(t *testing.T) {
	h, helper, cur := soundBannerTest(t)
	h.sendBannerShow(bannerTestSession, bannerTestPrompt(), "")
	helper.wantBanner(t, bannerTestSession, plainBanner)
	other := newConsentHelper(t, []string{ipc.ScopeConsentUI})
	cur.Store(other.session)
	setSound(h, bannerTestSession, true)
	helper.wantBanner(t, bannerTestSession, heardBanner)
	if env := other.recvWithin(100 * time.Millisecond); env != nil {
		t.Fatalf("a second pill: %+v", env)
	}
}

// A start waits for no notice: its answer is due.
func TestShowingAnIndicatorDoesNotWaitForAFailedNotice(t *testing.T) {
	native := remoteProbe(t, ipc.HelperRoleUser, 501, []string{"notify", ipc.ScopeConsentUIFallback}, []string{"remote.session@1"})
	h := noticeHeartbeat(t, []string{"remote.session"}, native)
	recordSoundResults(h)
	h.bannerHideRetryDelays = []time.Duration{3 * time.Second}
	h.bannerUISessionFn = func(string) *sessionbroker.Session { return nil }
	h.banners.shown = map[string]*shownBanner{bannerTestSession: {prompt: bannerTestPrompt(), label: heardBanner}}
	prompt := consentPrompt("block", 30_000)
	start := time.Now()
	h.showSessionIndicator(remoteTestSession, prompt, "")
	if took := time.Since(start); took > time.Second {
		t.Fatalf("it took %v", took)
	}
	firstShow(t, native)
}
