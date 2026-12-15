package onedrivehelper

import (
	"testing"
	"time"
)

func TestDecideNudge(t *testing.T) {
	const fp = "v1:aaaa"
	tests := []struct {
		name string
		in   NudgeInput
		want NudgeDecision
	}{
		{
			// The regression this file exists for: the agent wrote the entries
			// before OneDrive finished its silent sign-in, so the first poke
			// landed on no account slot. Once the account is there and has
			// settled, the nudge must still happen.
			name: "entries written earlier, OneDrive now signed in and settled, library unmounted",
			in:   NudgeInput{SignedIn: true, SignedInFor: NudgeSettle, HasUnmounted: true, Fingerprint: fp},
			want: NudgeDecision{Poke: true, Record: true, Reason: NudgeReasonCatchUp},
		},
		{
			name: "signed in but not settled yet: do not restart OneDrive mid first-run",
			in:   NudgeInput{SignedIn: true, SignedInFor: NudgeSettle - time.Second, HasUnmounted: true, Fingerprint: fp},
			want: NudgeDecision{},
		},
		{
			name: "not signed in: nothing to poke",
			in:   NudgeInput{HasUnmounted: true, Fingerprint: fp},
			want: NudgeDecision{},
		},
		{
			// A library the user has no access to never mounts. One nudge per
			// fingerprint, ever: OneDrive must not be restarted every heartbeat.
			name: "already nudged for this exact set and account",
			in:   NudgeInput{SignedIn: true, SignedInFor: time.Hour, HasUnmounted: true, Marker: fp, Fingerprint: fp},
			want: NudgeDecision{},
		},
		{
			name: "marker from a different set or account does not suppress",
			in:   NudgeInput{SignedIn: true, SignedInFor: time.Hour, HasUnmounted: true, Marker: "v1:bbbb", Fingerprint: fp},
			want: NudgeDecision{Poke: true, Record: true, Reason: NudgeReasonCatchUp},
		},
		{
			name: "everything mounted: nothing to do",
			in:   NudgeInput{SignedIn: true, SignedInFor: time.Hour, Fingerprint: fp},
			want: NudgeDecision{},
		},
		{
			name: "entries changed while signed in and settled: nudge now and record",
			in:   NudgeInput{Changed: true, SignedIn: true, SignedInFor: time.Hour, HasUnmounted: true, Fingerprint: fp},
			want: NudgeDecision{Poke: true, Record: true, Reason: NudgeReasonChanged},
		},
		{
			// Unchanged behaviour (poke on change), but not recorded: the poke
			// may land on nothing, so the catch-up above must stay armed.
			name: "entries changed before sign-in: poke is attempted but not recorded",
			in:   NudgeInput{Changed: true, HasUnmounted: true, Fingerprint: fp},
			want: NudgeDecision{Poke: true, Reason: NudgeReasonChanged},
		},
		{
			name: "entries changed while signed in but unsettled: not recorded",
			in:   NudgeInput{Changed: true, SignedIn: true, SignedInFor: time.Second, HasUnmounted: true, Fingerprint: fp},
			want: NudgeDecision{Poke: true, Reason: NudgeReasonChanged},
		},
		{
			name: "entries changed (last one removed) while settled: nothing to record",
			in:   NudgeInput{Changed: true, SignedIn: true, SignedInFor: time.Hour},
			want: NudgeDecision{Poke: true, Reason: NudgeReasonChanged},
		},
		{
			name: "no fingerprint (nothing entitled) never records or catches up",
			in:   NudgeInput{SignedIn: true, SignedInFor: time.Hour, HasUnmounted: true},
			want: NudgeDecision{},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := DecideNudge(tt.in); got != tt.want {
				t.Fatalf("DecideNudge(%+v) = %+v, want %+v", tt.in, got, tt.want)
			}
		})
	}
}

func TestNudgeFingerprint(t *testing.T) {
	base := NudgeFingerprint("PC-1", []string{"lib-b", "lib-a"}, []string{"User@Contoso.com"})
	if base == "" {
		t.Fatal("fingerprint for a non-empty set must not be empty")
	}
	if got := NudgeFingerprint("pc-1", []string{"lib-a", "lib-b"}, []string{"user@contoso.com"}); got != base {
		t.Fatalf("order and case must not change the fingerprint: %q vs %q", got, base)
	}
	if got := NudgeFingerprint("PC-1", []string{"lib-a", "lib-b", "lib-c"}, []string{"user@contoso.com"}); got == base {
		t.Fatal("a newly entitled library must change the fingerprint")
	}
	if got := NudgeFingerprint("PC-1", []string{"lib-a", "lib-b"}, []string{"other@contoso.com"}); got == base {
		t.Fatal("a different signed-in account must change the fingerprint")
	}
	// A roamed profile carries the marker to another machine: it must not match there.
	if got := NudgeFingerprint("PC-2", []string{"lib-a", "lib-b"}, []string{"user@contoso.com"}); got == base {
		t.Fatal("a different machine must change the fingerprint")
	}
	// Field boundary: ("ab","c") must not collide with ("a","bc").
	if NudgeFingerprint("PC-1", []string{"ab", "c"}, nil) == NudgeFingerprint("PC-1", []string{"a", "bc"}, nil) {
		t.Fatal("library ids must be delimited")
	}
	if got := NudgeFingerprint("PC-1", nil, []string{"user@contoso.com"}); got != "" {
		t.Fatalf("no entitled libraries must give an empty fingerprint, got %q", got)
	}
}

func TestSignInTracker(t *testing.T) {
	tr := newSignInTracker()
	t0 := time.Date(2026, 12, 8, 15, 48, 0, 0, time.UTC)

	if d := tr.observe("sid-1", false, t0); d != 0 {
		t.Fatalf("not signed in must report 0, got %v", d)
	}
	if d := tr.observe("sid-1", true, t0.Add(time.Minute)); d != 0 {
		t.Fatalf("first signed-in sighting must report 0, got %v", d)
	}
	if d := tr.observe("sid-1", true, t0.Add(4*time.Minute)); d != 3*time.Minute {
		t.Fatalf("want 3m since first sighting, got %v", d)
	}
	// Another user's session is tracked independently.
	if d := tr.observe("sid-2", true, t0.Add(4*time.Minute)); d != 0 {
		t.Fatalf("sid-2 first sighting must report 0, got %v", d)
	}
	// Signing out resets the clock: the next sign-in settles from scratch.
	tr.observe("sid-1", false, t0.Add(5*time.Minute))
	if d := tr.observe("sid-1", true, t0.Add(6*time.Minute)); d != 0 {
		t.Fatalf("sign-out must reset the clock, got %v", d)
	}
}

func TestSignInTrackerRetain(t *testing.T) {
	tr := newSignInTracker()
	t0 := time.Date(2026, 12, 8, 15, 48, 0, 0, time.UTC)
	tr.observe("sid-1", true, t0)
	tr.observe("sid-2", true, t0)
	tr.markNudged("sid-1", "v1:aaaa")
	tr.markNudged("sid-2", "v1:bbbb")

	// sid-1 logs off: its session is no longer listed, so it is never observed
	// as signed out. retain must forget it anyway.
	tr.retain([]string{"sid-2"})

	if d := tr.observe("sid-1", true, t0.Add(time.Hour)); d != 0 {
		t.Fatalf("a returning user must settle from scratch, got %v", d)
	}
	if got := tr.nudgedFor("sid-1"); got != "" {
		t.Fatalf("a departed user's nudge record must be dropped, got %q", got)
	}
	if d := tr.observe("sid-2", true, t0.Add(time.Hour)); d != time.Hour {
		t.Fatalf("a user still present keeps their clock, got %v", d)
	}
	if got := tr.nudgedFor("sid-2"); got != "v1:bbbb" {
		t.Fatalf("a user still present keeps their nudge record, got %q", got)
	}
}
