package userhelper

import (
	"encoding/json"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

func TestHelperSendsTheSoundStateToTheService(t *testing.T) {
	c := &Client{desktopMgr: newHelperDesktopManager(ipc.HelperRoleUser, "")}
	var gotType string
	var got any
	c.wireDesktopAudioReports(func(_, msgType string, payload any) error {
		gotType, got = msgType, payload
		return nil
	})
	audio := ipc.SessionAudio{SegmentID: "00112233445566778899aabbccddeeff", Enabled: true}
	c.desktopMgr.mgr.OnSessionAudio("desk-1", audio)
	if want := (ipc.DesktopSessionAudioNotice{SessionID: "desk-1", Audio: audio}); gotType != ipc.TypeDesktopSessionAudio || got != want {
		t.Fatalf("sent %s %+v, want %+v", gotType, got, want)
	}
}

// The whole sentence reaches the screen, whatever the name.
func TestBannerSentence(t *testing.T) {
	const sentence = " is connected and can hear this computer"
	for name, want := range map[string]string{
		"Billy":  "Billy" + sentence,
		"":       "A technician" + sentence,
		"\u202e": "A technician" + sentence,
		"Dana Reyes from Northwind Managed Services and Consulting": "Dana Reyes from Northwind Managed Ser…" + sentence,
	} {
		if got := BannerSentence(name, sentence); got != want {
			t.Errorf("%q: got %q, want %q", name, got, want)
		}
	}
}

// The service sends relabels and the hide in order; the pill must end in the
// state of the last message.
func TestBannerMessagesAreCarriedOutInOrder(t *testing.T) {
	oldShow, oldHide := showBannerFn, hideBannerFn
	t.Cleanup(func() {
		bannerOpMu.Lock()
		defer bannerOpMu.Unlock()
		showBannerFn, hideBannerFn, bannerSessionID = oldShow, oldHide, ""
	})
	var got []string
	showBannerFn = func(label string, _ int64) bool {
		if len(got) == 0 {
			time.Sleep(20 * time.Millisecond) // the window is created
		}
		got = append(got, label)
		return true
	}
	done := make(chan struct{})
	hideBannerFn = func() { got = append(got, "hidden"); close(done) }

	c := &Client{}
	want := []string{}
	send := func(msgType string, payload any) {
		raw, _ := json.Marshal(payload)
		if _, err := c.dispatch(&ipc.Envelope{Type: msgType, Payload: raw}); err != nil {
			t.Fatal(err)
		}
	}
	c.banners.do("broken", func() { panic("must not stop the queue") })
	for i := range 50 {
		label := strconv.Itoa(i)
		want = append(want, label)
		send(ipc.TypeBannerShow, ipc.BannerShowRequest{SessionID: "s", Label: label})
	}
	send(ipc.TypeBannerHide, map[string]string{"sessionId": "s"})
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the pill was not hidden")
	}
	if want = append(want, "hidden"); !slices.Equal(got, want) {
		t.Fatalf("order = %v", got)
	}
}
