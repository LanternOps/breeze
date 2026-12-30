package desktop

import (
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"

	"github.com/pion/webrtc/v4"
)

// Variables for the tests of a whole session start.
var (
	canCaptureAudio = audioCaptureSupported
	sessionSettings = newDesktopSettingEngine
)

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

// A viewer's offer has one section each for the picture, the sound and the data
// channels, and one BUNDLE group. The rewrite copies from one section to
// another, so an offer with more than these is not touched.
const (
	maxOfferSections = 16 // with the part before any m= line
	maxOfferBundles  = 4
)

// cleanAudioOffer rewrites the audio sections of a viewer's offer, so that
// none of them can end the session: pion fails the whole negotiation for a
// codec without a mapping, and for a track whose codec was not agreed.
//
// With accept, the first audio section keeps PCMU and no other codec, if it
// has it. pion takes the codecs of a kind from its first section only. Every
// other audio section becomes a refused one, which the answer refuses too.
// The other sections stay as they are, unless one has to take over the lead of
// the bundle. An offer over the limits above is returned as it came.
func cleanAudioOffer(offer string, accept bool) (cleaned string, agreed bool) {
	if strings.Count(offer, "\nm=") >= maxOfferSections || strings.Count(offer, "\na=group:BUNDLE ") > maxOfferBundles {
		return offer, false
	}
	lines := strings.SplitAfter(offer, "\n")
	var sections [][]string // the first is the part before any m= line
	for i, line := range lines {
		if i == 0 || strings.HasPrefix(line, "m=") {
			sections = append(sections, nil)
		}
		last := len(sections) - 1
		sections[last] = append(sections[last], line)
	}

	refused := map[string][]string{} // what was offered, by mid
	first := true
	for i, section := range sections {
		if !strings.HasPrefix(section[0], "m=audio ") {
			continue
		}
		mid, _ := sdpAttribute(section, "mid")
		if occurs(lines, "a=mid:"+mid) != 1 {
			mid = "" // missing, empty, or the mid of another section too
		}
		if accept && first && mid != "" {
			if kept := pcmuOnly(section); kept != nil {
				sections[i] = kept
				agreed, first = true, false
				continue
			}
		}
		first = false
		if mid == "" { // pion wants one for every section
			mid = fmt.Sprintf("refused-audio-%d", len(refused))
		}
		refused[mid] = section
		sections[i] = []string{"m=audio 0 UDP/TLS/RTP/SAVPF 0\r\n", "c=IN IP4 0.0.0.0\r\n", "a=inactive\r\n", "a=mid:" + mid + "\r\n"}
	}
	leaveBundle(sections, refused)
	return strings.Join(slices.Concat(sections...), ""), agreed
}

// pcmuOnly returns an audio section with PCMU as its only codec, and nil when
// it has none, is refused already, or does not want to receive.
func pcmuOnly(section []string) []string {
	m := strings.Fields(section[0]) // m=audio <port> <proto> <payload type>...
	if len(m) < 3 {
		return nil
	}
	if _, err := strconv.ParseUint(m[1], 10, 16); err != nil {
		return nil
	}
	_, bundleOnly := sdpAttribute(section, "bundle-only")
	_, sendOnly := sdpAttribute(section, "sendonly")
	_, inactive := sdpAttribute(section, "inactive")
	if m[1] == "0" && !bundleOnly || sendOnly || inactive {
		return nil
	}
	for _, pt := range m[3:] {
		if _, err := strconv.ParseUint(pt, 10, 7); err != nil {
			continue
		}
		codec, mapped := sdpAttribute(section, "rtpmap", pt)
		if !mapped && pt == "0" { // its fixed meaning
			codec = "PCMU/8000"
		}
		if !strings.EqualFold(strings.TrimSuffix(codec, "/1"), "PCMU/8000") {
			continue
		}
		// Left out is what belongs to the other codecs or to sending.
		kept := []string{"m=audio " + m[1] + " UDP/TLS/RTP/SAVPF " + pt + "\r\n", "c=IN IP4 0.0.0.0\r\n"}
		kept = append(kept, attributeLines(section, keptAudioAttributes)...)
		return append(kept, "a=rtpmap:"+pt+" PCMU/8000\r\n")
	}
	return nil
}

// transportAttributes say how to connect.
var transportAttributes = []string{
	"ice-ufrag", "ice-pwd", "ice-options", "fingerprint", "setup", "candidate", "end-of-candidates",
}

// cryptex has to be the same in every section.
var keptAudioAttributes = append([]string{
	"mid", "recvonly", "sendrecv", "bundle-only", "rtcp", "rtcp-mux", "rtcp-rsize", "cryptex",
}, transportAttributes...)

// attributeLines returns the lines of a section with one of these attributes.
func attributeLines(section, names []string) (found []string) {
	for _, line := range section {
		line = strings.TrimRight(line, "\r\n")
		name, isAttribute := strings.CutPrefix(line, "a=")
		name, _, _ = strings.Cut(name, ":")
		if isAttribute && slices.Contains(names, name) {
			found = append(found, line+"\r\n")
		}
	}
	return found
}

// sdpAttribute returns the value of a section's first a=name line; with arg,
// of its first a=name:arg line.
func sdpAttribute(section []string, name string, arg ...string) (value string, found bool) {
	for _, line := range attributeLines(section, []string{name}) {
		_, value, _ := strings.Cut(strings.TrimSpace(line), ":")
		if len(arg) == 0 {
			return value, true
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

// leaveBundle takes refused sections out of the offer's BUNDLE groups. pion
// then answers them with port 0. The first section of a group leads it: pion
// reads only there how to connect. So when that one is refused, the next takes
// over what it does not say itself.
func leaveBundle(sections [][]string, refused map[string][]string) {
	head := sections[0]
	for i, line := range head {
		if !strings.HasPrefix(line, "a=group:BUNDLE ") {
			continue
		}
		group := strings.Fields(line)
		left := slices.DeleteFunc(slices.Clone(group), func(mid string) bool { return refused[mid] != nil })
		head[i] = strings.Join(left, " ") + "\r\n"
		if len(left) < 2 {
			continue
		}
		next := func(section []string) bool {
			mid, _ := sdpAttribute(section, "mid")
			return mid == left[1]
		}
		j := slices.IndexFunc(sections, next)
		if j < 0 || slices.ContainsFunc(sections[j+1:], next) {
			continue // no such section, or it is not clear which one leads
		}
		sections[j] = leadBundle(sections[j], refused[group[1]])
	}
}

// leadBundle gives a section what the leader before it said and it does not.
func leadBundle(section, before []string) []string {
	ufrag, own := sdpAttribute(section, "ice-ufrag")
	if theirs, _ := sdpAttribute(before, "ice-ufrag"); own && ufrag != theirs {
		return section // it can connect by itself
	}
	led := slices.Clone(section)
	for _, name := range transportAttributes {
		if _, has := sdpAttribute(section, name); !has {
			led = append(led, attributeLines(before, []string{name})...)
		}
	}
	return led
}
