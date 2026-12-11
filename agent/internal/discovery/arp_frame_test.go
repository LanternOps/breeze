//go:build cgo

package discovery

import (
	"bytes"
	"net"
	"testing"
)

func TestARPRequestFrame(t *testing.T) {
	src := net.HardwareAddr{0x02, 0x00, 0x00, 0x00, 0x00, 0x01}
	frame, err := arpRequestFrame(src, net.IPv4(192, 0, 2, 1), net.IPv4(192, 0, 2, 7))
	if err != nil {
		t.Fatal(err)
	}
	want := []byte{
		0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, // Ethernet
		0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x01, // ARP header, request
		0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 192, 0, 2, 1, // sender
		0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 192, 0, 2, 7, // target
	}
	want = append(want, make([]byte, 60-len(want))...) // padded to the Ethernet minimum
	if !bytes.Equal(frame, want) {
		t.Fatalf("frame = % x\nwant    % x", frame, want)
	}
	if _, _, ok := parseARPReply(frame); ok {
		t.Fatal("a request must not parse as a reply")
	}
}

func TestParseARPReply(t *testing.T) {
	reply := []byte{
		0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x00, 0x00, 0x00, 0x00, 0x07, 0x08, 0x06,
		0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x02, // reply
		0x02, 0x00, 0x00, 0x00, 0x00, 0x07, 192, 0, 2, 7,
		0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 192, 0, 2, 1,
	}
	ip, mac, ok := parseARPReply(reply)
	if !ok || ip != "192.0.2.7" || mac != "02:00:00:00:00:07" {
		t.Fatalf("parseARPReply = %q %q %v", ip, mac, ok)
	}
	for name, data := range map[string][]byte{"empty": nil, "truncated": reply[:20], "not ARP": append(append([]byte{}, reply[:12]...), 0x08, 0x00)} {
		if _, _, ok := parseARPReply(data); ok {
			t.Errorf("%s: parsed as a reply", name)
		}
	}
}
