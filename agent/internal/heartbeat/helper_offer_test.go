package heartbeat

import (
	"bytes"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/logging"
)

type fakeHelperOffer struct {
	installed string
	onDisk    bool
	calls     []string
}

func (f *fakeHelperOffer) DowngradeFloorVersion() string { return f.installed }
func (f *fakeHelperOffer) IsInstalled() bool             { return f.onDisk }
func (f *fakeHelperOffer) CheckUpdate(v string)          { f.calls = append(f.calls, "check:"+v) }
func (f *fakeHelperOffer) WithdrawOffer()                { f.calls = append(f.calls, "withdraw") }

// #6927: a heartbeat with no helperUpgradeTo must clear the pending version,
// or a withdrawn offer keeps driving download + msiexec forever.
func TestApplyHelperOfferWithdrawsOnEmptyOffer(t *testing.T) {
	f := &fakeHelperOffer{}
	applyHelperOffer(f, "")
	if want := []string{"withdraw"}; !reflect.DeepEqual(f.calls, want) {
		t.Fatalf("calls=%v, want %v", f.calls, want)
	}
}

func TestApplyHelperOfferFreshInstall(t *testing.T) {
	f := &fakeHelperOffer{}
	applyHelperOffer(f, "0.117.0")
	if want := []string{"check:0.117.0"}; !reflect.DeepEqual(f.calls, want) {
		t.Fatalf("calls=%v, want %v", f.calls, want)
	}
}

// A refused downgrade is neither accepted nor treated as a withdrawal.
func TestApplyHelperOfferRefusedDowngradeTouchesNothing(t *testing.T) {
	f := &fakeHelperOffer{installed: "0.117.0", onDisk: true}
	applyHelperOffer(f, "0.116.0")
	if len(f.calls) != 0 {
		t.Fatalf("calls=%v, want none for a refused downgrade", f.calls)
	}
}

// #13141: with the install deleted the floor is the last known version. A
// reinstall of that version (the server's bootstrap offer when it is already
// the latest) is accepted; an older signed release is still refused.
func TestApplyHelperOfferDeletedInstallReinstallsSameVersion(t *testing.T) {
	f := &fakeHelperOffer{installed: "0.117.0", onDisk: false}
	applyHelperOffer(f, "0.117.0")
	if want := []string{"check:0.117.0"}; !reflect.DeepEqual(f.calls, want) {
		t.Fatalf("calls=%v, want %v", f.calls, want)
	}
}

func TestApplyHelperOfferDeletedInstallStillRefusesDowngrade(t *testing.T) {
	f := &fakeHelperOffer{installed: "0.117.0", onDisk: false}
	applyHelperOffer(f, "0.116.0")
	if len(f.calls) != 0 {
		t.Fatalf("calls=%v, want none for a downgrade below the last known version", f.calls)
	}
}

// #14383: an installed helper whose version cannot be read stays refused, but
// it is no security event and is said once per target, not on every heartbeat.
func TestApplyHelperOfferUnreadableVersionIsSaidOnce(t *testing.T) {
	var buf bytes.Buffer
	logging.Init("text", "info", &buf)
	t.Cleanup(func() { logging.Init("text", "info", os.Stdout); unreadableHelperVersion.clear() })

	f := &fakeHelperOffer{installed: "", onDisk: true}
	for range 3 {
		applyHelperOffer(f, "0.133.0")
	}
	if len(f.calls) != 0 {
		t.Fatalf("calls=%v, want none", f.calls)
	}
	if got := strings.Count(buf.String(), "cannot be read"); got != 1 {
		t.Fatalf("said %d times, want once:\n%s", got, buf.String())
	}
	if strings.Contains(buf.String(), "SECURITY") {
		t.Fatalf("reported as a security refusal:\n%s", buf.String())
	}
	applyHelperOffer(f, "0.134.0")
	if got := strings.Count(buf.String(), "cannot be read"); got != 2 {
		t.Fatalf("a new target must be said again, got %d", got)
	}

	// A real downgrade is still reported as one, every time.
	buf.Reset()
	d := &fakeHelperOffer{installed: "0.133.0", onDisk: true}
	applyHelperOffer(d, "0.132.0")
	applyHelperOffer(d, "0.132.0")
	if got := strings.Count(buf.String(), "SECURITY"); got != 2 {
		t.Fatalf("downgrade reported %d times, want 2", got)
	}
}
