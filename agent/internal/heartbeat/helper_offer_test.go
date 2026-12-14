package heartbeat

import (
	"reflect"
	"testing"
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
