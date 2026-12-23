package desktop

import (
	"fmt"
	"log/slog"
	"slices"
	"strings"

	"github.com/pion/webrtc/v4"
)

// canCaptureAudio is a variable for the tests of a whole session start.
var canCaptureAudio = audioCaptureSupported

// negotiateAudio adds the track for the device's sound when it can be captured
// here and the offer can carry it. Otherwise the track is nil. The offer to go
// on with is the returned one: whatever is wrong with its sound, it is still
// good for the picture and the control channels.
func negotiateAudio(pc *webrtc.PeerConnection, offer string, canCapture bool) (string, *webrtc.TrackLocalStaticSample) {
	cleaned, agreed := cleanAudioOffer(offer, canCapture)
	if !agreed {
		return cleaned, nil
	}
	track, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypePCMU, ClockRate: pcmuRate, Channels: 1},
		"audio", "desktop-audio",
	)
	if err == nil {
		_, err = pc.AddTrack(track)
	}
	if err != nil {
		slog.Warn("Session goes on without audio", "error", err.Error())
		cleaned, _ = cleanAudioOffer(offer, false)
		return cleaned, nil
	}
	return cleaned, track
}

// cleanAudioOffer rewrites the audio sections of a viewer's offer, so that
// none of them can end the session: pion fails the whole negotiation for a
// codec without a mapping, and for a track whose codec was not agreed.
//
// With accept, the first audio section keeps PCMU and no other codec, if it
// has it. pion takes the codecs of a kind from its first section only. Every
// other audio section becomes a refused one, which the answer refuses too.
// The rest of the offer is not touched.
func cleanAudioOffer(offer string, accept bool) (cleaned string, agreed bool) {
	lines := strings.SplitAfter(offer, "\n")
	var out strings.Builder
	var refused []string
	for i, first := 0, true; i < len(lines); {
		end := i + 1
		for end < len(lines) && !strings.HasPrefix(lines[end], "m=") {
			end++
		}
		section := lines[i:end]
		i = end
		if !strings.HasPrefix(section[0], "m=audio ") {
			out.WriteString(strings.Join(section, ""))
			continue
		}
		mid, _ := sdpAttribute(section, "mid")
		if occurs(lines, "a=mid:"+mid) != 1 {
			mid = "" // missing, empty, or the mid of another section too
		}
		if accept && first && mid != "" {
			if kept, ok := pcmuOnly(section); ok {
				out.WriteString(kept)
				agreed, first = true, false
				continue
			}
		}
		first = false
		if mid == "" { // pion wants one for every section
			mid = fmt.Sprintf("refused-audio-%d", len(refused))
		}
		refused = append(refused, mid)
		out.WriteString("m=audio 0 UDP/TLS/RTP/SAVPF 0\r\nc=IN IP4 0.0.0.0\r\n" +
			"a=inactive\r\na=mid:" + mid + "\r\n")
	}
	return dropFromBundle(out.String(), refused), agreed
}

// pcmuOnly returns an audio section with PCMU as its only codec, and false
// when it has none, is refused already, or does not want to receive.
func pcmuOnly(section []string) (string, bool) {
	m := strings.Fields(section[0]) // m=audio <port> <proto> <payload type>...
	if len(m) < 4 {
		return "", false
	}
	_, bundleOnly := sdpAttribute(section, "bundle-only")
	_, sendOnly := sdpAttribute(section, "sendonly")
	_, inactive := sdpAttribute(section, "inactive")
	if m[1] == "0" && !bundleOnly || sendOnly || inactive {
		return "", false
	}
	payload := ""
	for _, pt := range m[3:] {
		codec, mapped := sdpAttribute(section, "rtpmap", pt)
		if !mapped && pt == "0" { // its fixed meaning
			codec = "PCMU/8000"
		}
		if strings.EqualFold(strings.TrimSuffix(codec, "/1"), "PCMU/8000") {
			payload = pt
			break
		}
	}
	if payload == "" {
		return "", false
	}

	var kept strings.Builder
	kept.WriteString(strings.Join(append(m[:3:3], payload), " ") + "\r\n")
	for _, line := range section[1:] {
		name, _, _ := strings.Cut(strings.TrimRight(line, "\r\n"), ":")
		// Left out is what belongs to the other codecs or to sending.
		if !strings.HasPrefix(name, "a=") || slices.Contains(keptAudioAttributes, name[2:]) {
			kept.WriteString(line)
		}
	}
	kept.WriteString("a=rtpmap:" + payload + " PCMU/8000\r\n")
	return kept.String(), true
}

var keptAudioAttributes = []string{
	"mid", "recvonly", "sendrecv", "bundle-only", "rtcp", "rtcp-mux", "rtcp-rsize",
	"setup", "fingerprint", "ice-ufrag", "ice-pwd", "ice-options", "candidate", "end-of-candidates",
}

// sdpAttribute returns the value of a section's first a=name line; with arg,
// of its first a=name:arg line.
func sdpAttribute(section []string, name string, arg ...string) (value string, found bool) {
	for _, line := range section {
		key, value, _ := strings.Cut(strings.TrimRight(line, "\r\n"), ":")
		if key != "a="+name {
			continue
		}
		if len(arg) == 0 {
			return strings.TrimSpace(value), true
		}
		if first, rest, _ := strings.Cut(value, " "); first == arg[0] {
			return strings.TrimSpace(rest), true
		}
	}
	return "", false
}

func occurs(lines []string, want string) (n int) {
	for _, line := range lines {
		if strings.TrimRight(line, "\r\n") == want {
			n++
		}
	}
	return n
}

// dropFromBundle takes refused sections out of the offer's BUNDLE groups. pion
// then answers them with port 0, and none of them carries the others.
func dropFromBundle(offer string, mids []string) string {
	if len(mids) == 0 {
		return offer
	}
	lines := strings.SplitAfter(offer, "\n")
	for i, line := range lines {
		if strings.HasPrefix(line, "m=") {
			break
		}
		if !strings.HasPrefix(line, "a=group:BUNDLE") {
			continue
		}
		fields := slices.DeleteFunc(strings.Fields(line), func(f string) bool { return slices.Contains(mids, f) })
		lines[i] = strings.Join(fields, " ") + "\r\n"
	}
	return strings.Join(lines, "")
}
