//go:build darwin && cgo

package desktop

import "testing"

func TestSpaceIsAKeyOnMacOS(t *testing.T) {
	for _, key := range []string{" ", "space", " Space "} {
		if code, ok := keyNameToKeycode[normalizeKeyName(key)]; !ok || code != 0x31 {
			t.Errorf("%q: keycode %#x (%v), want 0x31", key, code, ok)
		}
	}
}
