package desktop

import (
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// A device that can capture, and a server that does not allow sound: the same
// answers as from a device without sound.
func TestNoSoundWithoutThePolicy(t *testing.T) {
	viewer, control, answer := startWithPolicy(t, false, true, videoFirst, func(offer string) string { return offer })
	if audio := mediaSection(answer, "audio"); !strings.HasPrefix(audio, "audio 0 ") {
		t.Fatalf("the audio section is not refused:\n%s", answer)
	}
	wantPictureAndControl(t, viewer, control, answer)
	status := make(chan string, 8)
	control.OnMessage(func(m webrtc.DataChannelMessage) {
		if strings.Contains(string(m.Data), "audio_status") {
			status <- string(m.Data)
		}
	})
	if err := control.SendText(`{"type":"toggle_audio","value":1}`); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-status:
		if got != audioUnavailable {
			t.Fatalf("got %s", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("toggle_audio was not refused")
	}
}

// Without a track nothing may capture.
func TestNoCaptureWithoutATrack(t *testing.T) {
	s := audioAgent(t)
	s.startAudio(&fakeAudio{onStart: func() { t.Error("a capture was started") }})
}

// soundReports records what a session reports.
type soundReports struct {
	mu  sync.Mutex
	got []ipc.SessionAudio
}

func (r *soundReports) hook(sessionID string, a ipc.SessionAudio) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.got = append(r.got, a)
}

func (r *soundReports) all() []ipc.SessionAudio {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.got)
}

// want waits until the reports are the given states; "end" is the last report.
func (r *soundReports) want(t *testing.T, when string, states ...string) {
	t.Helper()
	var got []string
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		got = got[:0]
		for _, a := range r.all() {
			switch {
			case a.Ended && a.Enabled:
				t.Fatalf("%s: ended with the sound on: %+v", when, a)
			case a.Ended:
				got = append(got, "end")
			case a.Enabled:
				got = append(got, "on")
			default:
				got = append(got, "off")
			}
		}
		if slices.Equal(got, states) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: reported %v, want %v", when, got, states)
		}
	}
}

func reportingSession(t *testing.T) (*Session, *soundReports) {
	s, _ := audioSession(t)
	r := &soundReports{}
	s.onSessionAudio = r.hook
	return s, r
}

func toggleSound(s *Session, on bool) {
	value := "0"
	if on {
		value = "1"
	}
	s.handleControlMessage([]byte(`{"type":"toggle_audio","value":` + value + `}`))
}

// The report is about sound that can be heard, not about the viewer's wish.
func TestSoundIsReportedWhileItCanBeHeard(t *testing.T) {
	s, r := reportingSession(t)
	toggleSound(s, true)
	time.Sleep(20 * time.Millisecond)
	r.want(t, "before a capture runs")

	capture := &fakeAudio{}
	s.startAudio(capture)
	r.want(t, "the capture runs", "on")
	toggleSound(s, true)
	toggleSound(s, false)
	r.want(t, "off", "on", "off")
	toggleSound(s, true)
	r.want(t, "on again", "on", "off", "on")
	capture.ended()
	r.want(t, "the capture ended", "on", "off", "on", "off")
	toggleSound(s, true)
	s.Stop()
	r.want(t, "the end", "on", "off", "on", "off", "end")

	for _, a := range r.all() {
		if a.SegmentID != r.all()[0].SegmentID || len(a.SegmentID) != 32 {
			t.Fatalf("one session, one segment: %+v", r.all())
		}
	}
	other, r2 := reportingSession(t)
	other.startAudio(&fakeAudio{})
	toggleSound(other, true)
	r2.want(t, "another session", "on")
	if r2.all()[0].SegmentID == r.all()[0].SegmentID {
		t.Fatal("two sessions share a segment")
	}
}

func TestSoundOnAtTheEndIsReportedOff(t *testing.T) {
	s, r := reportingSession(t)
	s.startAudio(&fakeAudio{})
	toggleSound(s, true)
	s.Stop()
	r.want(t, "the end", "on", "off", "end")
}

func TestASessionThatWasNeverHeardReportsNothing(t *testing.T) {
	for name, capture := range map[string]AudioCapturer{
		"off":              &fakeAudio{},
		"a failed capture": &fakeAudio{startErr: errors.New("no playback device")},
	} {
		t.Run(name, func(t *testing.T) {
			s, r := reportingSession(t)
			if name != "off" {
				toggleSound(s, true)
			}
			s.startAudio(capture)
			s.Stop()
			time.Sleep(20 * time.Millisecond)
			r.want(t, "never on")
		})
	}
}

// A receiver that hangs (an IPC write) holds up neither the control channel
// nor memory, and still learns that the sound was on, and the last state.
func TestASlowReceiverOfSoundReports(t *testing.T) {
	s, r := reportingSession(t)
	release := make(chan struct{})
	entered := make(chan struct{})
	var once sync.Once
	s.onSessionAudio = func(id string, a ipc.SessionAudio) {
		once.Do(func() { close(entered) })
		<-release
		r.hook(id, a)
	}
	s.startAudio(&fakeAudio{})
	toggleSound(s, true)
	<-entered // it holds the first "on"
	for range 200 {
		toggleSound(s, false)
		toggleSound(s, true)
	}
	toggleSound(s, false)
	s.audio.mu.Lock()
	waiting := len(s.audio.reports)
	s.audio.mu.Unlock()
	if waiting > 3 {
		t.Fatalf("%d reports are waiting", waiting)
	}
	close(release)
	r.want(t, "after the wait", "on", "off", "on", "off")
}
