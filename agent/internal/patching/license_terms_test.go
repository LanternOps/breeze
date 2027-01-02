package patching

import (
	"errors"
	"testing"
)

func TestEnsureLicenseTerms(t *testing.T) {
	readErr, acceptErr := errors.New("no such property"), errors.New("access denied")
	tests := []struct {
		name       string
		accepted   bool
		readErr    error
		autoAccept bool
		acceptErr  error
		wantCalled bool
		want       error
	}{
		{name: "accepted already, switch off", accepted: true},
		{name: "accepted already, switch on: not accepted again", accepted: true, autoAccept: true},
		{name: "not accepted, switch off: stops", want: errLicenseTermsNotAccepted},
		{name: "not accepted, switch on: accepts", autoAccept: true, wantCalled: true},
		{name: "accepting fails: stops with that error", autoAccept: true, acceptErr: acceptErr, wantCalled: true, want: acceptErr},
		{name: "unreadable, switch off: goes on", readErr: readErr},
		{name: "unreadable, switch on: accepts", readErr: readErr, autoAccept: true, wantCalled: true},
		{name: "unreadable and accepting fails: goes on", readErr: readErr, autoAccept: true, acceptErr: acceptErr, wantCalled: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			called := false
			err := ensureLicenseTerms(
				func() (bool, error) { return tt.accepted, tt.readErr },
				tt.autoAccept,
				func() error { called = true; return tt.acceptErr },
			)
			if !errors.Is(err, tt.want) {
				t.Errorf("error = %v, want %v", err, tt.want)
			}
			if called != tt.wantCalled {
				t.Errorf("accept called = %v, want %v", called, tt.wantCalled)
			}
		})
	}
}

// termsAwareProvider is a fakeProvider that also takes the license terms setting.
type termsAwareProvider struct {
	fakeProvider
	got []bool
}

func (p *termsAwareProvider) SetAutoAcceptLicenseTerms(accept bool) { p.got = append(p.got, accept) }

func TestPatchManagerSetAutoAcceptLicenseTerms(t *testing.T) {
	aware := &termsAwareProvider{fakeProvider: fakeProvider{id: "windows_update"}}
	// The plain provider has no setter: reaching the end without a panic covers it.
	m := NewPatchManager(&fakeProvider{id: "chocolatey"}, aware)
	m.SetAutoAcceptLicenseTerms(true)
	m.SetAutoAcceptLicenseTerms(false)
	if len(aware.got) != 2 || !aware.got[0] || aware.got[1] {
		t.Fatalf("provider got %v, want [true false]", aware.got)
	}
}
