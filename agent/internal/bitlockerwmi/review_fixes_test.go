package bitlockerwmi

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

// Review fix: WMI hands CIM string arrays to scripting clients as arrays of
// VARIANTs, so the protector ids are read element by element and checked.
func TestStringsFromValues(t *testing.T) {
	got, err := stringsFromValues([]any{"{a}", "{b}"})
	if err != nil || len(got) != 2 || got[0] != "{a}" || got[1] != "{b}" {
		t.Fatalf("got (%v, %v)", got, err)
	}
	if got, err := stringsFromValues(nil); err != nil || len(got) != 0 {
		t.Fatalf("empty: got (%v, %v)", got, err)
	}
	if _, err := stringsFromValues([]any{"{a}", int32(4)}); err == nil {
		t.Fatal("a non-string element must be an error, not a guess")
	}
}

// #13259 review: DisableCount 0 means "suspended until resumed", so a count
// below 1 is refused before any WMI call. 15 is the Win32 method's maximum.
func TestSuspendCountArg(t *testing.T) {
	for _, bad := range []int{-1, 0, 16} {
		if _, err := suspendCountArg(bad); err == nil {
			t.Errorf("suspendCountArg(%d): want an error", bad)
		}
	}
	for _, ok := range []int{1, 2, 15} {
		if got, err := suspendCountArg(ok); err != nil || got != int32(ok) {
			t.Errorf("suspendCountArg(%d) = (%d, %v)", ok, got, err)
		}
	}
}

// Review fix: only a failure to reach the provider can mean "not installed".
// Once the volume was found, every error is a failed read, whatever its code.
func TestClassifyAtStage(t *testing.T) {
	if got := classifyAt(stageConnect, []uint32{0x8004100E}, ""); got != classNotInstalled {
		t.Fatalf("connect-stage invalid namespace = %v, want not installed", got)
	}
	for _, codes := range [][]uint32{{0x80041002}, {0x80041010}, {0x8004100E}} {
		if got := classifyAt(stageVolume, codes, "Invalid class"); got != classReadFailed {
			t.Fatalf("volume-stage %#x = %v, want read failed", codes, got)
		}
	}
}

// Review fix: protection off on an encrypted volume whose suspend count cannot
// be read (a clear key waiting for activation, an indefinite suspension) is
// someone else's suspension, never a failed read.
func TestStatusFromUnknownCount(t *testing.T) {
	got, err := statusFromCount(1, 0, 0, false, false)
	want := restartsuspend.Status{Installed: true, Suspended: true, Remaining: -1}
	if err != nil || got != want {
		t.Fatalf("got (%+v, %v), want %+v", got, err, want)
	}
	got, err = statusFromCount(1, 0, 2, true, true)
	want = restartsuspend.Status{Installed: true, Suspended: true, Remaining: 2, NeedsPIN: true}
	if err != nil || got != want {
		t.Fatalf("got (%+v, %v), want %+v", got, err, want)
	}
}
