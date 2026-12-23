package desktop

import (
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// audioAgent is a Session on a peer connection built as StartSession builds
// it, with the audio track only where canCapture.
func audioAgent(t *testing.T, canCapture bool) *Session {
	t.Helper()
	se := newDesktopSettingEngine()
	se.SetIncludeLoopbackCandidate(true)
	api, err := newDesktopAPI(se)
	if err != nil {
		t.Fatal(err)
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	video, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
		SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f",
	}, "video", "desktop")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pc.AddTrack(video); err != nil {
		t.Fatal(err)
	}
	s := newTestSession("audio-" + t.Name())
	s.peerConn = pc
	if s.audioTrack, err = addAudioTrack(pc, canCapture); err != nil {
		t.Fatal(err)
	}
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		s.mu.Lock()
		s.controlDC = dc
		s.mu.Unlock()
		dc.OnMessage(func(m webrtc.DataChannelMessage) { s.handleControlMessage(m.Data) })
	})
	return s
}

// audioViewer is the viewer's peer: a video section, one for audio if asked,
// and the control channel.
func audioViewer(t *testing.T, audio bool) (*webrtc.PeerConnection, *webrtc.DataChannel) {
	t.Helper()
	pc := newViewerPeer(t)
	kinds := []webrtc.RTPCodecType{webrtc.RTPCodecTypeVideo}
	if audio {
		kinds = append(kinds, webrtc.RTPCodecTypeAudio)
	}
	for _, kind := range kinds {
		if _, err := pc.AddTransceiverFromKind(kind, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			t.Fatal(err)
		}
	}
	dc, err := pc.CreateDataChannel("control", nil)
	if err != nil {
		t.Fatal(err)
	}
	return pc, dc
}

// negotiate runs offer and answer with full gathering and returns the answer.
func negotiate(t *testing.T, viewer, agent *webrtc.PeerConnection) string {
	t.Helper()
	settle := func(pc *webrtc.PeerConnection, d webrtc.SessionDescription, err error) webrtc.SessionDescription {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		gathered := webrtc.GatheringCompletePromise(pc)
		if err := pc.SetLocalDescription(d); err != nil {
			t.Fatal(err)
		}
		<-gathered
		return *pc.LocalDescription()
	}
	offer, err := viewer.CreateOffer(nil)
	offer = settle(viewer, offer, err)
	answer, err := createAnswer(agent, offer.SDP)
	answer = settle(agent, answer, err)
	if err := viewer.SetRemoteDescription(answer); err != nil {
		t.Fatalf("the viewer refuses the answer: %v\n%s", err, answer.SDP)
	}
	return answer.SDP
}

// mediaSection returns the section of sdp for kind, or "".
func mediaSection(sdp, kind string) string {
	for _, section := range strings.Split(sdp, "\r\nm=")[1:] {
		if strings.HasPrefix(section, kind+" ") {
			return section
		}
	}
	return ""
}

func TestAnswerCarriesAudioWhenOffered(t *testing.T) {
	agent := audioAgent(t, true)
	viewer, _ := audioViewer(t, true)
	sdp := negotiate(t, viewer, agent.peerConn)
	audio := mediaSection(sdp, "audio")
	if !strings.Contains(audio, "a=sendonly") || !strings.Contains(audio, "PCMU/8000") || strings.HasPrefix(audio, "audio 0 ") {
		t.Fatalf("the answer does not send PCMU:\n%s", sdp)
	}
	if video := mediaSection(sdp, "video"); !strings.Contains(video, "a=sendonly") || !strings.Contains(video, "H264/90000") {
		t.Fatalf("the answer does not send video:\n%s", sdp)
	}
}

// The offer of older viewers.
func TestAnswerWithoutAudioOfferStillHasVideo(t *testing.T) {
	agent := audioAgent(t, true)
	viewer, _ := audioViewer(t, false)
	sdp := negotiate(t, viewer, agent.peerConn)
	if !strings.Contains(mediaSection(sdp, "video"), "a=sendonly") {
		t.Fatalf("the answer does not send video:\n%s", sdp)
	}
	if mediaSection(sdp, "audio") != "" {
		t.Fatalf("the answer has a section that was not offered:\n%s", sdp)
	}
}

// Where nothing can capture, an offer with audio still gets a session, and the
// viewer gets no audio track, so it shows no entry.
func TestAnswerWithoutCaptureOffersNoSound(t *testing.T) {
	agent := audioAgent(t, false)
	viewer, dc := audioViewer(t, true)
	tracks := make(chan string, 4)
	viewer.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) { tracks <- track.Kind().String() })
	opened := make(chan struct{})
	dc.OnOpen(func() { close(opened) })
	sdp := negotiate(t, viewer, agent.peerConn)
	if audio := mediaSection(sdp, "audio"); audio == "" || strings.Contains(audio, "a=send") {
		t.Fatalf("the audio section must be there and must not send:\n%s", sdp)
	}
	if !strings.Contains(mediaSection(sdp, "video"), "a=sendonly") {
		t.Fatalf("the answer does not send video:\n%s", sdp)
	}
	select {
	case <-opened:
	case <-time.After(15 * time.Second):
		t.Fatal("the control channel did not open")
	}
	select {
	case kind := <-tracks:
		t.Fatalf("the viewer got a track (%s) without a frame having been sent", kind)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestAudioTrackOnlyWhereSoundIsCaptured(t *testing.T) {
	if got, want := audioCaptureSupported(), NewAudioCapturer() != nil; got != want {
		t.Fatalf("audioCaptureSupported() = %v, but NewAudioCapturer() captures: %v", got, want)
	}
}

// fakeAudio is a capturer whose frames and end a test controls.
type fakeAudio struct {
	startErr error
	onStart  func()

	mu      sync.Mutex
	frame   func([]byte)
	ended   func()
	stopped int
}

func (f *fakeAudio) Start(frame func([]byte), ended func()) error {
	if f.onStart != nil {
		f.onStart()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.frame, f.ended = frame, ended
	return f.startErr
}

func (f *fakeAudio) Stop() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stopped++
}

func (f *fakeAudio) stops() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stopped
}

func TestAudioReachesTheViewerWhileItIsOn(t *testing.T) {
	agent := audioAgent(t, true)
	viewer, dc := audioViewer(t, true)
	packets := make(chan *rtp.Packet, 256)
	viewer.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			p, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			packets <- p
		}
	})
	status := make(chan string, 4)
	dc.OnMessage(func(m webrtc.DataChannelMessage) { status <- string(m.Data) })
	opened := make(chan struct{})
	dc.OnOpen(func() { close(opened) })
	negotiate(t, viewer, agent.peerConn)
	select {
	case <-opened:
	case <-time.After(15 * time.Second):
		t.Fatal("the control channel did not open")
	}

	capture := &fakeAudio{}
	agent.startAudio(capture)
	send := func(n int) {
		for range n {
			capture.frame(make([]byte, pcmuFrameSize))
			time.Sleep(2 * time.Millisecond)
		}
	}
	toggle := func(value string) {
		t.Helper()
		want := value == "1"
		if err := dc.SendText(`{"type":"toggle_audio","value":` + value + `}`); err != nil {
			t.Fatal(err)
		}
		for deadline := time.Now().Add(5 * time.Second); agent.audioEnabled.Load() != want; {
			if time.Now().After(deadline) {
				t.Fatalf("toggle_audio %s did not arrive", value)
			}
			time.Sleep(time.Millisecond)
		}
	}
	none := func(when string) {
		t.Helper()
		select {
		case <-packets:
			t.Fatalf("a frame arrived %s", when)
		case <-time.After(200 * time.Millisecond):
		}
	}

	send(5)
	none("before the sound was switched on")

	toggle("1")
	send(20)
	var last *rtp.Packet
	for i := range 20 {
		select {
		case p := <-packets:
			if len(p.Payload) != pcmuFrameSize {
				t.Fatalf("frame %d has %d bytes", i, len(p.Payload))
			}
			if last != nil && (p.Timestamp-last.Timestamp != 160 || p.SequenceNumber-last.SequenceNumber != 1) {
				t.Fatalf("frame %d: timestamp +%d, sequence +%d; want +160, +1", i, p.Timestamp-last.Timestamp, p.SequenceNumber-last.SequenceNumber)
			}
			last = p
		case <-time.After(5 * time.Second):
			t.Fatalf("only %d of 20 frames arrived", i)
		}
	}

	toggle("0")
	send(10)
	none("after the sound was switched off")

	toggle("1")
	capture.ended()
	select {
	case got := <-status:
		if got != `{"available":false,"type":"audio_status"}` {
			t.Fatalf("got %s", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the viewer was not told that the capture ended")
	}
	send(5)
	none("after the viewer was told that there is no sound")
}

// controlLog records what an agent without a live peer would send.
func controlLog(s *Session) func() []string {
	var mu sync.Mutex
	var sent []string
	s.audio.unavailableSent = func(body map[string]any) {
		b, _ := json.Marshal(body)
		mu.Lock()
		defer mu.Unlock()
		sent = append(sent, string(b))
	}
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), sent...)
	}
}

const audioUnavailable = `{"available":false,"type":"audio_status"}`

func wantSent(t *testing.T, when string, got []string, want int) {
	t.Helper()
	if len(got) != want {
		t.Fatalf("%s: sent %v, want %d messages", when, got, want)
	}
	for _, m := range got {
		if m != audioUnavailable {
			t.Fatalf("%s: sent %s, want %s", when, m, audioUnavailable)
		}
	}
}

func audioSession(t *testing.T) (*Session, func() []string) {
	s := audioAgent(t, true)
	return s, controlLog(s)
}

func TestAudioThatFailsToStart(t *testing.T) {
	s, sent := audioSession(t)
	capture := &fakeAudio{startErr: errors.New("no playback device")}
	s.startAudio(capture)
	wantSent(t, "before anyone asked", sent(), 0)
	if capture.stops() != 1 {
		t.Fatalf("stopped %d times, want 1", capture.stops())
	}
	// Each click gets an answer; switching off does not.
	s.handleControlMessage([]byte(`{"type":"toggle_audio","value":1}`))
	wantSent(t, "on", sent(), 1)
	s.handleControlMessage([]byte(`{"type":"toggle_audio","value":0}`))
	wantSent(t, "off", sent(), 1)
	s.handleControlMessage([]byte(`{"type":"toggle_audio","value":1}`))
	wantSent(t, "on again", sent(), 2)
	s.Stop()
	if capture.stops() != 1 {
		t.Fatalf("stopped %d times after the session, want 1", capture.stops())
	}
}

// The control channel can be faster than the start of the capture.
func TestAudioSwitchedOnWhileTheCaptureStarts(t *testing.T) {
	s, sent := audioSession(t)
	s.startAudio(&fakeAudio{startErr: errors.New("no playback device"), onStart: func() {
		s.handleControlMessage([]byte(`{"type":"toggle_audio","value":1}`))
		wantSent(t, "while it starts", sent(), 0)
	}})
	wantSent(t, "after it failed", sent(), 1)
}

func TestAudioWithoutACapturer(t *testing.T) {
	s, sent := audioSession(t)
	s.startAudio(nil)
	s.handleControlMessage([]byte(`{"type":"toggle_audio","value":1}`))
	wantSent(t, "on", sent(), 1)
}

func TestAudioThatEndsLater(t *testing.T) {
	s, sent := audioSession(t)
	capture := &fakeAudio{}
	s.startAudio(capture)
	capture.ended()
	wantSent(t, "with the sound off", sent(), 0)
	s.handleControlMessage([]byte(`{"type":"toggle_audio","value":1}`))
	wantSent(t, "on", sent(), 1)
	s.Stop()
	if capture.stops() != 1 {
		t.Fatalf("stopped %d times, want 1: its COM objects are still open", capture.stops())
	}
}

func TestAudioOfASessionThatEndsWhileTheCaptureStarts(t *testing.T) {
	s, sent := audioSession(t)
	capture := &fakeAudio{onStart: s.Stop}
	s.startAudio(capture)
	if capture.stops() != 1 {
		t.Fatalf("stopped %d times, want 1", capture.stops())
	}
	wantSent(t, "after the end", sent(), 0)
}

// Run with -race: start, end, toggles and the cleanup are on four goroutines.
func TestAudioLifetimeIsRaceFree(t *testing.T) {
	for range 50 {
		s := newTestSession("audio-race")
		s.audioTrack, _ = webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypePCMU, ClockRate: 8000}, "audio", "x")
		controlLog(s)
		capture := &fakeAudio{}
		var wg sync.WaitGroup
		wg.Go(func() { s.startAudio(capture); capture.frame(make([]byte, pcmuFrameSize)); capture.ended() })
		wg.Go(func() { s.setAudioEnabled(true); s.setAudioEnabled(false) })
		wg.Go(s.Stop)
		wg.Wait()
		if capture.stops() != 1 {
			t.Fatalf("stopped %d times, want 1", capture.stops())
		}
	}
}
