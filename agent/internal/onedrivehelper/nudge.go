package onedrivehelper

import (
	"crypto/sha256"
	"encoding/hex"
	"sort"
	"strings"
	"sync"
	"time"
)

// When to tell OneDrive to process TenantAutoMount now.
//
// OneDrive works through TenantAutoMount on its own multi-hour timer. Setting
// TimerAutoMount=1 under a signed-in work-account slot and restarting OneDrive
// makes it run within seconds (spike 2026-06-19). The poke used to be sent only
// in the heartbeat that wrote the entries. On a new profile that heartbeat
// lands before OneDrive's silent sign-in has created the account slot, so the
// poke wrote nothing, was never repeated, and the libraries waited hours.
//
// The decision is now made from state on every heartbeat: a signed-in session
// with an entitled library still unmounted gets one nudge per fingerprint
// (machine + entitled set + signed-in accounts). The fingerprint is persisted
// in the user's hive by the caller, so a library that can never mount (the user
// has no access to the site, or chose "Stop sync") is nudged once, not once per
// heartbeat or per agent restart. Worst case is two OneDrive restarts for one
// fingerprint: the unrecorded poke-on-change before OneDrive has settled, then
// the recorded catch-up.

// NudgeSettle is how long a work account must have been seen signed in before a
// catch-up nudge restarts OneDrive. The account slot appears while OneDrive is
// still running first-run setup (creating the sync root, moving known
// folders); restarting it in those seconds would interrupt that.
const NudgeSettle = 2 * time.Minute

const (
	// NudgeReasonChanged — entries were written or removed this heartbeat.
	NudgeReasonChanged = "entries_changed"
	// NudgeReasonCatchUp — entries were already in place, OneDrive is signed in
	// now, and a library is still unmounted with no nudge recorded for this set.
	NudgeReasonCatchUp = "signed_in_unmounted"
)

// NudgeInput is one session's state for one heartbeat.
type NudgeInput struct {
	// Changed: a TenantAutoMount value was written or removed this heartbeat.
	Changed bool
	// SignedIn: the session has a OneDrive work account with a readable UPN.
	SignedIn bool
	// SignedInFor: how long this agent process has seen it signed in.
	SignedInFor time.Duration
	// HasUnmounted: a library written for this session is not mounted.
	HasUnmounted bool
	// Marker: the fingerprint recorded by the last nudge ("" if none).
	Marker string
	// Fingerprint: NudgeFingerprint for the current set ("" if nothing entitled).
	Fingerprint string
}

// NudgeDecision says what to do for the session. Poke: set TimerAutoMount (and
// restart OneDrive if the policy allows). Record: persist Fingerprint as the
// marker, only once the poke has landed on an account slot.
type NudgeDecision struct {
	Poke   bool
	Record bool
	Reason string
}

// DecideNudge is pure: no registry, no clock.
func DecideNudge(in NudgeInput) NudgeDecision {
	settled := in.SignedIn && in.SignedInFor >= NudgeSettle
	if in.Changed {
		// Poke on change as before. It is recorded only when it can be trusted
		// to have reached a settled, signed-in OneDrive; otherwise the catch-up
		// below stays armed for a later heartbeat.
		return NudgeDecision{Poke: true, Record: settled && in.Fingerprint != "", Reason: NudgeReasonChanged}
	}
	if settled && in.HasUnmounted && in.Fingerprint != "" && in.Marker != in.Fingerprint {
		return NudgeDecision{Poke: true, Record: true, Reason: NudgeReasonCatchUp}
	}
	return NudgeDecision{}
}

// NudgeFingerprint identifies "this set of entitled libraries for these
// signed-in accounts on this machine". Order-insensitive; UPNs and the machine
// name compare case-insensitively. The machine is part of it because the marker
// lives in the user's hive, which can roam: a profile arriving on another
// machine must not carry "already nudged" with it. Empty when nothing is
// entitled, which never records and never catches up.
func NudgeFingerprint(machine string, libraryIDs, upns []string) string {
	if len(libraryIDs) == 0 {
		return ""
	}
	ids := append([]string(nil), libraryIDs...)
	sort.Strings(ids)
	accounts := make([]string, 0, len(upns))
	for _, u := range upns {
		accounts = append(accounts, strings.ToLower(u))
	}
	sort.Strings(accounts)

	h := sha256.New()
	h.Write([]byte(strings.ToLower(machine)))
	h.Write([]byte{2})
	for _, id := range ids {
		h.Write([]byte(id))
		h.Write([]byte{0})
	}
	h.Write([]byte{1})
	for _, a := range accounts {
		h.Write([]byte(a))
		h.Write([]byte{0})
	}
	return "v1:" + hex.EncodeToString(h.Sum(nil)[:12])
}

// signInTracker remembers when each user (by SID) was first seen signed in to
// OneDrive by this agent process. In memory only: after an agent restart a
// long-signed-in user simply waits NudgeSettle again.
//
// It also remembers the fingerprint each user was last nudged for, so a hive
// that refuses the persisted marker still gets one nudge per agent run instead
// of one per heartbeat.
type signInTracker struct {
	mu     sync.Mutex
	since  map[string]time.Time
	nudged map[string]string
}

func newSignInTracker() *signInTracker {
	return &signInTracker{since: map[string]time.Time{}, nudged: map[string]string{}}
}

// retain forgets every SID not in active. Only active sessions are observed,
// so a user who logs off is never seen "signed out"; without this their clock
// would keep running and a later logon would skip the settle wait.
func (t *signInTracker) retain(active []string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	keep := make(map[string]bool, len(active))
	for _, sid := range active {
		keep[sid] = true
	}
	for sid := range t.since {
		if !keep[sid] {
			delete(t.since, sid)
		}
	}
	for sid := range t.nudged {
		if !keep[sid] {
			delete(t.nudged, sid)
		}
	}
}

func (t *signInTracker) markNudged(sid, fingerprint string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.nudged[sid] = fingerprint
}

func (t *signInTracker) nudgedFor(sid string) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.nudged[sid]
}

// observe records this heartbeat's sighting and returns how long sid has been
// continuously seen signed in (0 on the first sighting or when not signed in).
func (t *signInTracker) observe(sid string, signedIn bool, now time.Time) time.Duration {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !signedIn {
		delete(t.since, sid)
		return 0
	}
	first, ok := t.since[sid]
	if !ok {
		t.since[sid] = now
		return 0
	}
	return now.Sub(first)
}
