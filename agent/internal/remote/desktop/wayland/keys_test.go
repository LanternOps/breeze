package wayland

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
)

func TestKeysymMatchesX11(t *testing.T) {
	for _, name := range []string{"!", "@", "?", ":", "a", "A", "enter", "é"} {
		sym, ok := x11.KeysymForName(name)
		if !ok || sym == 0 {
			t.Fatalf("%q did not map (%d, %v)", name, sym, ok)
		}
	}
	if _, ok := x11.KeysymForName("not-a-key"); ok {
		t.Fatal("unknown key should not map")
	}
}

func TestButtonCode(t *testing.T) {
	if buttonCode("left") != 0x110 || buttonCode("right") != 0x111 || buttonCode("") != 0x110 {
		t.Fatal(buttonCode("left"), buttonCode("right"), buttonCode(""))
	}
	if buttonCode("back") != 0x113 || buttonCode("forward") != 0x114 || buttonCode("middle") != 0x112 {
		t.Fatal(buttonCode("back"), buttonCode("forward"), buttonCode("middle"))
	}
}

func TestCanonicalKeyName(t *testing.T) {
	if canonicalKeyName("lwin") != "super" || canonicalKeyName("A") != "A" {
		t.Fatal(canonicalKeyName("lwin"), canonicalKeyName("A"))
	}
}
