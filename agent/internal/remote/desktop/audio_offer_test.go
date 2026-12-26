package desktop

import (
	"encoding/json"
	"net"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// startWithSound starts a whole session, with a fake screen and encoder, for
// an offer that edit has changed. kinds is the order of its media sections. It
// returns the viewer's connection, its control channel and the answer.
func startWithSound(t *testing.T, canCapture bool, kinds []webrtc.RTPCodecType, edit func(offer string) string) (*webrtc.PeerConnection, *webrtc.DataChannel, string) {
	t.Helper()
	return startWithPolicy(t, true, canCapture, kinds, edit)
}

func startWithPolicy(t *testing.T, allowed, canCapture bool, kinds []webrtc.RTPCodecType, edit func(offer string) string) (*webrtc.PeerConnection, *webrtc.DataChannel, string) {
	t.Helper()
	withRegisteredBackend(t, &fakeSessionBackend{session: newFakeBackendSession()})
	hardwareFactoriesMu.Lock()
	factories := hardwareFactories
	hardwareFactories = []taggedFactory{{factory: func(EncoderConfig) (encoderBackend, error) { return &pictureEncoder{}, nil }}}
	hardwareFactoriesMu.Unlock()
	// Both sides stay on the loopback interface: on some Macs two peers of a
	// test program never connect over the others.
	loopbackOnly := func(se webrtc.SettingEngine) webrtc.SettingEngine {
		se.SetIncludeLoopbackCandidate(true)
		se.SetIPFilter(net.IP.IsLoopback)
		return se
	}
	capture, settings := canCaptureAudio, sessionSettings
	canCaptureAudio = func() bool { return canCapture }
	sessionSettings = func() webrtc.SettingEngine { return loopbackOnly(newDesktopSettingEngine()) }
	t.Cleanup(func() {
		canCaptureAudio, sessionSettings = capture, settings
		hardwareFactoriesMu.Lock()
		hardwareFactories = factories
		hardwareFactoriesMu.Unlock()
	})

	viewer, err := webrtc.NewAPI(webrtc.WithSettingEngine(loopbackOnly(webrtc.SettingEngine{}))).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = viewer.Close() })
	for _, kind := range kinds {
		if _, err := viewer.AddTransceiverFromKind(kind, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			t.Fatal(err)
		}
	}
	control, err := viewer.CreateDataChannel("control", nil)
	if err != nil {
		t.Fatal(err)
	}
	offer, err := viewer.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(viewer)
	if err := viewer.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-gathered

	m := NewSessionManager()
	t.Cleanup(func() { m.StopSession("sound") })
	now := time.Now()
	answer, err := m.StartSession("sound", edit(viewer.LocalDescription().SDP), nil, 0, SessionPolicy{AudioHostToViewer: allowed, RevocationLease: &RevocationLease{
		Token: "t", ExpiresAt: now.Add(time.Hour), HardDeadline: now.Add(time.Hour), RenewEvery: time.Minute,
	}})
	if err != nil {
		t.Fatalf("the sound ended the session: %v", err)
	}
	return viewer, control, answer
}

// editAudio applies edit to the audio section of an SDP.
func editAudio(t *testing.T, sdp string, edit func(string) string) string {
	t.Helper()
	section := mediaSection(sdp, "audio")
	if section == "" {
		t.Fatal("no audio section in the offer")
	}
	return strings.Replace(sdp, section, edit(section), 1)
}

// pictureEncoder gives a small H.264 picture for each frame.
type pictureEncoder struct{ stubEncoder }

func (*pictureEncoder) Encode([]byte) ([]byte, error) {
	return []byte{0, 0, 0, 1, 0x67, 1, 2, 3, 0, 0, 0, 1, 0x68, 1, 2, 0, 0, 0, 1, 0x65, 1, 2, 3}, nil
}

// withCodecs replaces the codecs of an audio section.
func withCodecs(payloads string, lines ...string) func(string) string {
	return func(section string) string {
		var out []string
		for i, line := range strings.Split(strings.TrimSuffix(section, "\r\n"), "\r\n") {
			if i == 0 {
				line = strings.Join(append(strings.Fields(line)[:3], payloads), " ")
			}
			if strings.HasPrefix(line, "a=rtpmap:") || strings.HasPrefix(line, "a=fmtp:") || strings.HasPrefix(line, "a=rtcp-fb:") {
				continue
			}
			out = append(out, line)
		}
		end := ""
		if strings.HasSuffix(section, "\r\n") {
			end = "\r\n"
		}
		return strings.Join(append(out, lines...), "\r\n") + end
	}
}

func dropLine(prefix string) func(string) string {
	return func(section string) string {
		lines := strings.SplitAfter(section, "\r\n")
		kept := lines[:0]
		for _, line := range lines {
			if !strings.HasPrefix(line, prefix) {
				kept = append(kept, line)
			}
		}
		return strings.Join(kept, "")
	}
}

// Whatever is wrong with the offered sound, the picture and the control
// channel work, and StartSession gives no error.
func TestNoFaultOfTheSoundEndsTheSession(t *testing.T) {
	const pcmu = "a=rtpmap:0 PCMU/8000"
	for _, tc := range []struct {
		name  string
		agent bool // can capture sound
		sound bool // is agreed
		edit  func(string) string
	}{
		{"as a viewer offers it", true, true, func(s string) string { return s }},
		{"an agent that cannot capture", false, false, func(s string) string { return s }},
		{"only Opus", true, false, withCodecs("111", "a=rtpmap:111 opus/48000/2")},
		{"only G722", true, false, withCodecs("9", "a=rtpmap:9 G722/8000")},
		{"no codec that pion knows", true, false, withCodecs("98", "a=rtpmap:98 strange/8000")},
		{"PCMU at another rate", true, false, withCodecs("97", "a=rtpmap:97 PCMU/16000")},
		{"a codec without a mapping", true, false, withCodecs("99")},
		{"a codec without a mapping beside PCMU", true, true, withCodecs("99 0", pcmu)},
		{"a payload type that is too large", true, false, withCodecs("300", "a=rtpmap:300 PCMU/8000")},
		{"a port that is no number", true, false, func(s string) string { return strings.Replace(s, "audio 9 ", "audio x ", 1) }},
		{"an unknown protocol", true, true, func(s string) string { return strings.Replace(s, "UDP/TLS/RTP/SAVPF", "strange", 1) }},
		{"a broken connection line", true, true, func(s string) string { return strings.Replace(s, "c=IN IP4 0.0.0.0", "c=x", 1) }},
		{"a payload type that is no number", true, true, withCodecs("x 0", pcmu)},
		{"PCMU under another payload type", true, true, withCodecs("111 100", "a=rtpmap:111 opus/48000/2", "a=rtpmap:100 PCMU/8000")},
		{"PCMU by its fixed payload type", true, true, withCodecs("0")},
		{"payload type 0 for another codec", true, false, withCodecs("0", "a=rtpmap:0 strange/8000")},
		{"refused already", true, false, func(s string) string { return strings.Replace(s, "audio 9 ", "audio 0 ", 1) }},
		{"port 0 but bundle-only", true, true, func(s string) string {
			return strings.Replace(strings.Replace(s, "audio 9 ", "audio 0 ", 1), "a=mid:", "a=bundle-only\r\na=mid:", 1)
		}},
		{"a viewer that only sends", true, false, func(s string) string { return strings.Replace(s, "a=recvonly", "a=sendonly", 1) }},
		{"inactive", true, false, func(s string) string { return strings.Replace(s, "a=recvonly", "a=inactive", 1) }},
		{"a broken header extension", true, true, func(s string) string { return strings.Replace(s, "a=mid:", "a=extmap:x y\r\na=mid:", 1) }},
		{"no codec at all", true, false, func(s string) string { return "audio 9 UDP/TLS/RTP/SAVPF" + s[strings.Index(s, "\r\n"):] }},
		{"no mid", true, false, dropLine("a=mid:")},
		{"the mid of the video section", true, false, func(s string) string { return strings.Replace(s, "a=mid:1", "a=mid:0", 1) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			viewer, control, answer := startWithSound(t, tc.agent, videoFirst, func(offer string) string { return editAudio(t, offer, tc.edit) })
			audio := mediaSection(answer, "audio")
			if agreed := strings.Contains(audio, "a=sendonly") && strings.Contains(audio, " PCMU/8000"); agreed != tc.sound {
				t.Fatalf("sound agreed: want %v\n%s", tc.sound, answer)
			}
			if !tc.sound && !strings.HasPrefix(audio, "audio 0 ") {
				t.Fatalf("the audio section is not refused:\n%s", answer)
			}

			wantPictureAndControl(t, viewer, control, answer)
		})
	}
}

var videoFirst = []webrtc.RTPCodecType{webrtc.RTPCodecTypeVideo, webrtc.RTPCodecTypeAudio}

func wantPictureAndControl(t *testing.T, viewer *webrtc.PeerConnection, control *webrtc.DataChannel, answer string) {
	t.Helper()
	picture := make(chan struct{}, 1)
	viewer.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if _, _, err := track.ReadRTP(); err == nil && track.Kind() == webrtc.RTPCodecTypeVideo {
			picture <- struct{}{}
		}
	})
	answered := make(chan struct{}, 1)
	control.OnOpen(func() { _ = control.SendText(`{"type":"input_capabilities"}`) })
	control.OnMessage(func(m webrtc.DataChannelMessage) {
		var body struct{ Type string }
		if json.Unmarshal(m.Data, &body) == nil && body.Type == "input_capabilities" {
			select {
			case answered <- struct{}{}:
			default:
			}
		}
	})
	// The viewer knows its section by the mid it gave.
	answer = strings.Replace(answer, "a=mid:refused-audio-0", "a=mid:1", 1)
	if err := viewer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
		t.Fatalf("the viewer refuses the answer: %v\n%s", err, answer)
	}
	for what, done := range map[string]chan struct{}{"picture": picture, "answer on the control channel": answered} {
		select {
		case <-done:
		case <-time.After(15 * time.Second):
			t.Fatalf("no %s", what)
		}
	}
}

// The first section of a bundle can be the only one that says how to connect.
// When that is a refused audio section, the next one takes this over.
func TestRefusedSoundThatLeadsTheBundle(t *testing.T) {
	audioFirst := []webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo}
	strip := func(offer string, prefixes ...string) string {
		first := strings.Index(offer, "\r\nm=video")
		for _, prefix := range prefixes {
			offer = offer[:first] + "\r\n" + dropLine(prefix)(offer[first+2:])
		}
		return offer
	}
	for _, tc := range []struct {
		name string
		edit func(offer string) string
	}{
		{"every section says all", func(o string) string { return o }},
		{"only the first has candidates", func(o string) string { return strip(o, "a=candidate:", "a=end-of-candidates") }},
		{"only the first says anything", func(o string) string {
			return strip(o, "a=candidate:", "a=end-of-candidates", "a=ice-ufrag:", "a=ice-pwd:", "a=setup:", "a=fingerprint:")
		}},
		{"the others are bundle-only", func(o string) string {
			o = strip(o, "a=candidate:", "a=end-of-candidates", "a=ice-ufrag:", "a=ice-pwd:", "a=setup:", "a=fingerprint:")
			o = strings.Replace(o, "m=video 9 ", "m=video 0 ", 1)
			return strings.Replace(o, "a=mid:1\r\n", "a=mid:1\r\na=bundle-only\r\n", 1)
		}},
	} {
		for _, canCapture := range []bool{true, false} {
			t.Run(tc.name, func(t *testing.T) {
				edit := func(offer string) string {
					// pion says its fingerprint once at the top, a browser in each section.
					top, media, _ := strings.Cut(offer, "\r\nm=")
					fingerprint := regexp.MustCompile("a=fingerprint:.*\r\n").FindString(top + "\r\n")
					return tc.edit(dropLine("a=fingerprint:")(top+"\r\n") + "m=" + strings.ReplaceAll(media, "a=ice-ufrag:", fingerprint+"a=ice-ufrag:"))
				}
				viewer, control, answer := startWithSound(t, canCapture, audioFirst, edit)
				if sound := strings.Contains(mediaSection(answer, "audio"), "a=sendonly"); sound != canCapture {
					t.Fatalf("sound %v, want %v\n%s", sound, canCapture, answer)
				}
				wantPictureAndControl(t, viewer, control, answer)
			})
		}
	}
}

func TestTheNextSectionLeadsTheBundle(t *testing.T) {
	const audio = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=rtpmap:111 opus/48000/2\r\n"
	const how = "a=ice-ufrag:A\r\na=ice-pwd:P\r\na=fingerprint:F\r\na=candidate:1\r\na=candidate:2\r\n"
	const video = "m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:1\r\n"
	const data = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:2\r\n"
	const refused = "m=audio 0 UDP/TLS/RTP/SAVPF 0\r\nc=IN IP4 0.0.0.0\r\na=inactive\r\na=mid:0\r\n"
	for _, tc := range []struct{ name, offer, want string }{
		{"it says nothing", "v=0\r\na=group:BUNDLE 0 1 2\r\n" + audio + how + video + data,
			"v=0\r\na=group:BUNDLE 1 2\r\n" + refused + video + how + data},
		{"it has the same ICE user but no candidates", "v=0\r\na=group:BUNDLE 0 1\r\n" + audio + how + video + "a=ice-ufrag:A\r\na=ice-pwd:P\r\n",
			"v=0\r\na=group:BUNDLE 1\r\n" + refused + video + "a=ice-ufrag:A\r\na=ice-pwd:P\r\na=fingerprint:F\r\na=candidate:1\r\na=candidate:2\r\n"},
		{"it connects by itself", "v=0\r\na=group:BUNDLE 0 1\r\n" + audio + how + video + "a=ice-ufrag:B\r\n",
			"v=0\r\na=group:BUNDLE 1\r\n" + refused + video + "a=ice-ufrag:B\r\n"},
		{"there is none", "v=0\r\na=group:BUNDLE 0\r\n" + audio + how, "v=0\r\na=group:BUNDLE\r\n" + refused},
	} {
		if got, _ := cleanAudioOffer(tc.offer, true); got != tc.want {
			t.Errorf("%s: got\n%s\nwant\n%s", tc.name, got, tc.want)
		}
	}
}

// Without a track nothing is captured, and the agent says so when asked.
func TestTrackOnlyForAgreedSound(t *testing.T) {
	const offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=mid:0\r\na=recvonly\r\n"
	for _, tc := range []struct {
		offer      string
		canCapture bool
		want       bool
	}{{offer, true, true}, {offer, false, false}, {strings.Replace(offer, "SAVPF 0", "SAVPF 9", 1), true, false}} {
		pc := audioAgent(t).peerConn
		_, track := negotiateAudio(pc, tc.offer, tc.canCapture)
		if (track != nil) != tc.want || (len(pc.GetSenders()) > 1) != tc.want {
			t.Errorf("capture %v, offer %q: track %v and %d senders with the picture's, want sound: %v", tc.canCapture, tc.offer, track, len(pc.GetSenders()), tc.want)
		}
	}
}

func TestCleanAudioOffer(t *testing.T) {
	const head = "v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\na=group:BUNDLE 0 1 2 3\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=rtpmap:96 H264/90000\r\n"
	const good = "m=audio 9 UDP/TLS/RTP/SAVPF 111 0\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\na=recvonly\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 useinbandfec=1\r\na=rtpmap:0 PCMU/8000\r\n"
	const opus = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:2\r\na=recvonly\r\na=rtpmap:111 opus/48000/2\r\n"
	const tail = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:3\r\n"
	const kept = "m=audio 9 UDP/TLS/RTP/SAVPF 0\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\na=recvonly\r\na=rtpmap:0 PCMU/8000\r\n"
	refused := func(mid string) string {
		return "m=audio 0 UDP/TLS/RTP/SAVPF 0\r\nc=IN IP4 0.0.0.0\r\na=inactive\r\na=mid:" + mid + "\r\n"
	}
	bundle := func(mids string) string { return strings.Replace(head, "BUNDLE 0 1 2 3", "BUNDLE "+mids, 1) }
	for _, tc := range []struct {
		name, offer string
		accept      bool
		want        string
		agreed      bool
	}{
		{"no audio section", head + tail, true, head + tail, false},
		{"only PCMU stays", head + good + tail, true, head + kept + tail, true},
		{"the last line without its end", head + strings.TrimSuffix(good, "a=rtpmap:0 PCMU/8000\r\n") + "a=rtcp-mux", true, head + strings.Replace(kept, "a=recvonly\r\n", "a=recvonly\r\na=rtcp-mux\r\n", 1), true},
		{"encrypted header extensions as in the other sections", head + strings.Replace(good, "a=recvonly", "a=cryptex\r\na=recvonly", 1) + tail, true, head + strings.Replace(kept, "a=recvonly", "a=cryptex\r\na=recvonly", 1) + tail, true},
		{"nothing can capture", head + good + tail, false, bundle("0 2 3") + refused("1") + tail, false},
		{"the second section is refused", head + good + opus + tail, true, bundle("0 1 3") + kept + refused("2") + tail, true},
		{"of two good sections the first is kept", head + good + strings.Replace(good, "mid:1", "mid:2", 1) + tail, true, bundle("0 1 3") + kept + refused("2") + tail, true},
		{"the name in small letters, with its one channel", head + strings.Replace(good, "PCMU/8000", "pcmu/8000/1", 1) + tail, true, head + kept + tail, true},
		{"of two payload types the first is kept", head + strings.Replace(good, "SAVPF 111 0", "SAVPF 0 100", 1) + "a=rtpmap:100 PCMU/8000\r\n" + tail, true, head + kept + tail, true},
		{"an audio section cut short", head + "m=audio 9\r\na=mid:1\r\n" + tail, true, bundle("0 2 3") + refused("1") + tail, false},
		// pion would not take PCMU from it.
		{"a second section after a refused one", head + opus + good + tail, true, bundle("0 3") + refused("2") + refused("1") + tail, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, agreed := cleanAudioOffer(tc.offer, tc.accept)
			if got != tc.want || agreed != tc.agreed {
				t.Fatalf("agreed %v, want %v; got\n%s\nwant\n%s", agreed, tc.agreed, got, tc.want)
			}
		})
	}
}

// The rewrite may not make a large offer out of a small one, whatever is in it.
func TestCleanAudioOfferDoesNotGrow(t *testing.T) {
	const size = 65_536 // the most the server passes on
	head := "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n"
	leader := "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n"
	fill := func(offer, line string, upTo int) string {
		return offer + strings.Repeat(line, max(0, (upTo-len(offer))/len(line)))
	}
	candidate := "a=candidate:1\r\n"
	for _, tc := range []struct {
		name      string
		untouched bool
		offer     string
	}{
		{"the next mid many times", true, fill(
			fill(head+"a=group:BUNDLE 0 1\r\n"+leader, candidate, size/2), "m=video 9 x 1\r\na=mid:1\r\n", size)},
		{"the next mid a few times", false, fill(head+"a=group:BUNDLE 0 1\r\n"+
			strings.Repeat("m=video 9 x 1\r\na=mid:1\r\n", maxOfferSections-2)+leader, candidate, size)},
		{"many groups", true, fill(head, "a=group:BUNDLE 0 1\r\n", size/2) +
			fill(leader, candidate, size/2-100) + "m=video 9 x 1\r\na=mid:1\r\n"},
		{"many audio sections", true, fill(head+"a=group:BUNDLE 0 1\r\n", "m=audio 9 x 1\r\n", size)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, agreed := cleanAudioOffer(tc.offer, true)
			if agreed {
				t.Error("sound was agreed on")
			}
			if len(got) > len(tc.offer)+1000 {
				t.Errorf("%d bytes became %d", len(tc.offer), len(got))
			}
			if tc.untouched && got != tc.offer {
				t.Error("an offer over the limits was rewritten")
			}
		})
	}
}
