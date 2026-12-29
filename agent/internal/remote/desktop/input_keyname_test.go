package desktop

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
)

func TestTrimKeyName(t *testing.T) {
	tests := []struct{ name, key, want string }{
		{"space", " ", " "},
		{"tab", "\t", "\t"},
		{"no-break space", "\u00a0", "\u00a0"},
		{"ideographic space", "\u3000", "\u3000"},
		{"letter", "a", "a"},
		{"letter of several bytes", "é", "é"},
		{"control character that is no key", "\x00", "\x00"},
		{"line feed", "\n", ""},
		{"carriage return", "\r", ""},
		{"next line", "\u0085", ""},
		{"empty", "", ""},
		{"two spaces", "  ", ""},
		{"two no-break spaces", "\u00a0\u00a0", ""},
		{"letter between blanks", " a ", "a"},
		{"name", "Enter", "Enter"},
		{"name between blanks", " enter ", "enter"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := TrimKeyName(tt.key); got != tt.want {
				t.Fatalf("TrimKeyName(%q) = %q, want %q", tt.key, got, tt.want)
			}
		})
	}
}

// " " must name the space bar in the tables of Windows and Linux, press and
// release alike. macOS: input_darwin_space_test.go.
func TestSpaceIsAKeyOnWindowsAndLinux(t *testing.T) {
	scan := func(uint16) uint16 { return 0x39 }
	for _, up := range []bool{false, true} {
		got, ok := winKeyInputFor("", " ", up, scan)
		want, wantOK := winKeyInputFor("", "space", up, scan)
		if !ok || !wantOK || got != want || got.VK != 0x20 {
			t.Fatalf("up=%v: %+v (%v), want %+v (%v) with VK 0x20", up, got, ok, want, wantOK)
		}
	}
	if sym, ok := x11.KeysymForName(" "); !ok || sym != 0x20 {
		t.Fatalf("X keysym = %#x (%v), want 0x20", sym, ok)
	}
}

// The WebRTC half of the check that Paste Text gives the same key presses on
// both transports. The file holds what textToKeyEvents
// (packages/remote-desktop-ui/src/paste.ts) makes of "a b  c". The WebSocket
// half is TestPasteTextKeepsSpacesOverTheWebSocket in package heartbeat.
func TestPasteTextKeepsSpacesOverWebRTC(t *testing.T) {
	raw, err := os.ReadFile("testdata/paste_text_events.json")
	if err != nil {
		t.Fatal(err)
	}
	var events []json.RawMessage
	if err := json.Unmarshal(raw, &events); err != nil {
		t.Fatal(err)
	}
	s, inner := newSafeSession(t)
	for _, ev := range events {
		s.handleInputMessage(ev)
	}
	want := strings.Split("key_press:a:|key_press: :|key_press:b:|key_press: :|key_press: :|key_press:c:", "|")
	if got := inner.snapshot(); !slices.Equal(got, want) {
		t.Fatalf("injected %q, want %q", got, want)
	}
}
