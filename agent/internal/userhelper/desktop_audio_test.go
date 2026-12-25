package userhelper

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

func TestHelperSendsTheSoundStateToTheService(t *testing.T) {
	c := &Client{desktopMgr: newHelperDesktopManager("")}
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
		"Dana Reyes from Northwind Managed Services and Consulting": "Dana Reyes from Northwind Managed Services …" + sentence,
	} {
		if got := BannerSentence(name, sentence); got != want {
			t.Errorf("%q: got %q, want %q", name, got, want)
		}
	}
}
