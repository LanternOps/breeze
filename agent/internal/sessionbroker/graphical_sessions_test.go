package sessionbroker

// Tests for the one rule that decides which local accounts belong in the
// breeze group, and for the reconcile that applies it. Untagged so they run in
// the required Linux agent job; every system query is a fake, so nothing here
// reads the real console, the real session list or the real directory.

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"
)

// Shapes of `scutil` output for `show State:/Users/ConsoleUser`. The single
// session fixture is the shape macOS prints for one logged-in user.
const (
	scutilOneSession = `<dictionary> {
  GID : 20
  Name : alice
  SessionInfo : <array> {
    0 : <dictionary> {
      CGSSessionUniqueSessionUUID : 00000000-0000-0000-0000-000000000001
      kCGSSessionAuditIDKey : 100021
      kCGSSessionGroupIDKey : 20
      kCGSSessionIDKey : 257
      kCGSSessionLoginwindowSafeLogin : FALSE
      kCGSSessionOnConsoleKey : TRUE
      kCGSSessionSystemSafeBoot : FALSE
      kCGSSessionUserIDKey : 501
      kCGSSessionUserNameKey : alice
      kCGSessionLoginDoneKey : TRUE
      kCGSessionLongUserNameKey : Alice Example
      kSCSecuritySessionID : 100021
    }
  }
  UID : 501
}
`
	scutilTwoSessions = `<dictionary> {
  GID : 20
  Name : alice
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionIDKey : 257
      kCGSSessionOnConsoleKey : TRUE
      kCGSSessionUserIDKey : 501
      kCGSSessionUserNameKey : alice
      kCGSessionLoginDoneKey : TRUE
    }
    1 : <dictionary> {
      kCGSSessionIDKey : 258
      kCGSSessionOnConsoleKey : FALSE
      kCGSSessionUserIDKey : 502
      kCGSSessionUserNameKey : bob
      kCGSessionLoginDoneKey : TRUE
    }
  }
  UID : 501
}
`
	scutilLoginScreen = `<dictionary> {
  GID : 0
  Name : loginwindow
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionIDKey : 257
      kCGSSessionOnConsoleKey : TRUE
      kCGSSessionUserIDKey : 0
    }
  }
  UID : 0
}
`
	scutilSystemAccounts = `<dictionary> {
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 0
    }
    1 : <dictionary> {
      kCGSSessionUserIDKey : 88
    }
    2 : <dictionary> {
      kCGSSessionUserIDKey : 499
    }
    3 : <dictionary> {
      kCGSSessionUserIDKey : 501
    }
  }
}
`
	// A value that only looks like the key must not count: the decision reads
	// whole lines of exactly "kCGSSessionUserIDKey : <digits>".
	scutilLookalikeLines = `<dictionary> {
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 501
      kCGSessionLongUserNameKey : kCGSSessionUserIDKey : 777
      kCGSSessionUserNameKey : kCGSSessionUserIDKey
    }
  }
}
`
	scutilNoKey = "  No such key\n"
)

type fakeSessionSystem struct {
	ownerUID  int
	ownerErr  error
	state     string
	stateErr  error
	usernames map[int]string
	// gui is what launchd says about each uid's graphical session domain;
	// a uid it does not name has none. When gui is nil the fake is an honest
	// host: launchd holds a domain for the console owner and for every owner
	// the session list names, and for nobody else.
	gui map[int]GUISessionState
	// uidErr makes the name-to-uid lookup fail for an account.
	uidErr map[string]error
}

func (f fakeSessionSystem) ConsoleOwnerUID() (int, error)     { return f.ownerUID, f.ownerErr }
func (f fakeSessionSystem) ConsoleUserState() (string, error) { return f.state, f.stateErr }
func (f fakeSessionSystem) UsernameForUID(uid int) (string, error) {
	if name, ok := f.usernames[uid]; ok {
		return name, nil
	}
	return "", errors.New("no such user")
}

func (f fakeSessionSystem) UIDForUsername(name string) (int, bool, error) {
	if err := f.uidErr[name]; err != nil {
		return -1, false, err
	}
	for uid, n := range f.usernames {
		if n == name {
			return uid, true, nil
		}
	}
	return -1, false, nil
}

func (f fakeSessionSystem) GUISession(uid int) GUISessionState {
	if f.gui != nil {
		if st, ok := f.gui[uid]; ok {
			return st
		}
		return GUISessionAbsent
	}
	if slices.Contains(f.presentGUISessions(), uid) {
		return GUISessionPresent
	}
	return GUISessionAbsent
}

// presentGUISessions lists the uids for which launchd holds a graphical
// session domain on this fake host.
func (f fakeSessionSystem) presentGUISessions() []int {
	var out []int
	if f.gui != nil {
		for uid, st := range f.gui {
			if st == GUISessionPresent {
				out = append(out, uid)
			}
		}
		sort.Ints(out)
		return out
	}
	seen := map[int]bool{}
	if f.ownerErr == nil {
		seen[f.ownerUID] = true
	}
	if f.stateErr == nil {
		uids, _ := parseConsoleSessionUIDs(f.state)
		for _, uid := range uids {
			seen[uid] = true
		}
	}
	for uid := range seen {
		out = append(out, uid)
	}
	sort.Ints(out)
	return out
}

var testUsernames = map[int]string{
	0:   "root",
	88:  "_windowserver",
	499: "_lowservice",
	501: "alice",
	502: "bob",
	// carol has an account and no graphical login session.
	503: "carol",
	// sshuser has a shell account but owns no graphical login session.
	777: "sshuser",
	778: "other",
}

func TestResolveGraphicalSessionUsers(t *testing.T) {
	errQuery := errors.New("query failed")
	tests := []struct {
		name         string
		sys          fakeSessionSystem
		want         []string
		wantComplete bool
		wantErr      bool
	}{
		{
			name: "account with a graphical session is included",
			sys:  fakeSessionSystem{ownerUID: 501, state: scutilOneSession},
			want: []string{"alice"}, wantComplete: true,
		},
		{
			name: "two graphical sessions (fast user switching) include both accounts",
			sys:  fakeSessionSystem{ownerUID: 501, state: scutilTwoSessions},
			want: []string{"alice", "bob"}, wantComplete: true,
		},
		{
			name: "login screen with nobody signed in includes nobody",
			sys:  fakeSessionSystem{ownerUID: 0, state: scutilLoginScreen},
			want: nil, wantComplete: true,
		},
		{
			name: "root and system accounts are never included",
			sys:  fakeSessionSystem{ownerUID: 88, state: scutilSystemAccounts},
			want: []string{"alice"}, wantComplete: true,
		},
		{
			// A value that carries what looks like structure is never read as
			// structure, and the answer it is in cannot drive a removal.
			name: "only exact session-owner lines count",
			sys:  fakeSessionSystem{ownerUID: 0, state: scutilLookalikeLines},
			want: []string{"alice"}, wantComplete: false,
		},
		{
			// Without the session list a background session cannot be seen, so
			// the answer is marked incomplete and must not drive removals.
			name: "session list unreadable falls back to the console owner, incomplete",
			sys:  fakeSessionSystem{ownerUID: 501, stateErr: errQuery},
			want: []string{"alice"}, wantComplete: false,
		},
		{
			name: "session key absent is incomplete",
			sys:  fakeSessionSystem{ownerUID: 501, state: scutilNoKey},
			want: []string{"alice"}, wantComplete: false,
		},
		{
			// The session list is still used to add, but a failed read of
			// either answer means the agent cannot be sure who is signed in.
			name: "console owner unreadable still uses the session list, incomplete",
			sys:  fakeSessionSystem{ownerErr: errQuery, state: scutilTwoSessions},
			want: []string{"alice", "bob"}, wantComplete: false,
		},
		{
			name:    "both sources unreadable is an error",
			sys:     fakeSessionSystem{ownerErr: errQuery, stateErr: errQuery},
			wantErr: true,
		},
		{
			// A directory-service error is not proof that nobody owns the
			// session: the uid may belong to a recorded account that is signed
			// in, so the answer must not drive any removal.
			name: "a session uid that does not resolve to an account makes the answer incomplete",
			sys: fakeSessionSystem{ownerUID: 0, state: strings.Replace(scutilTwoSessions,
				"kCGSSessionUserIDKey : 502", "kCGSSessionUserIDKey : 9999", 1)},
			want: []string{"alice"}, wantComplete: false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if tc.sys.usernames == nil {
				tc.sys.usernames = testUsernames
			}
			got, err := ResolveGraphicalSessionUsers(tc.sys)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("want error, got %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !reflect.DeepEqual(got.Usernames, tc.want) {
				t.Errorf("Usernames = %q, want %q", got.Usernames, tc.want)
			}
			if got.Complete != tc.wantComplete {
				t.Errorf("Complete = %v, want %v", got.Complete, tc.wantComplete)
			}
		})
	}
}

// A session owner who cannot join is reported by uid with a reason that does
// not carry the name, so the daemon can log it.
func TestResolveReportsRefusedSessionOwners(t *testing.T) {
	names := map[int]string{501: "alice", 502: "bad:name"}
	sys := fakeSessionSystem{ownerUID: 501, usernames: names, state: scutilTwoSessions}
	got, err := ResolveGraphicalSessionUsers(sys)
	if err != nil {
		t.Fatal(err)
	}
	want := []RefusedSessionOwner{{UID: 502, Reason: "the account name contains ':'"}}
	if !reflect.DeepEqual(got.Refused, want) || got.Complete {
		t.Fatalf("Refused = %+v, Complete = %v; want %+v, false", got.Refused, got.Complete, want)
	}

	sys.usernames = map[int]string{501: "alice"}
	got, err = ResolveGraphicalSessionUsers(sys)
	if err != nil {
		t.Fatal(err)
	}
	want = []RefusedSessionOwner{{UID: 502, Reason: "the account name could not be looked up"}}
	if !reflect.DeepEqual(got.Refused, want) || got.Complete {
		t.Fatalf("Refused = %+v, Complete = %v; want %+v, false", got.Refused, got.Complete, want)
	}

	// A directory-shaped name joins like any other.
	sys.usernames = map[int]string{501: "alice", 502: "o'brien"}
	got, err = ResolveGraphicalSessionUsers(sys)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.Usernames, []string{"alice", "o'brien"}) || len(got.Refused) != 0 || !got.Complete {
		t.Fatalf("got %+v; want alice and o'brien, complete", got)
	}
}

// fakeGroup is an in-memory breeze group.
type fakeGroup struct {
	members map[string]bool
	// priorUnread makes Add report that the membership could not be read
	// before it appended (the macOS dscl path tolerates that read failing).
	priorUnread bool
	readErr     error
	addErr      error
	removeErr   error
	adds        []string
	removes     []string
}

func newFakeGroup(members ...string) *fakeGroup {
	g := &fakeGroup{members: map[string]bool{}}
	for _, m := range members {
		g.members[m] = true
	}
	return g
}

func (g *fakeGroup) IsMember(u string) (bool, error) {
	if g.readErr != nil {
		return false, g.readErr
	}
	return g.members[u], nil
}

func (g *fakeGroup) Add(u string) (IPCGroupAddResult, error) {
	if g.addErr != nil {
		return IPCGroupAddResult{}, g.addErr
	}
	if g.members[u] && !g.priorUnread {
		return IPCGroupAddResult{}, nil
	}
	g.members[u] = true
	g.adds = append(g.adds, u)
	return IPCGroupAddResult{Added: true, PriorUnknown: g.priorUnread}, nil
}

func (g *fakeGroup) Remove(u string) error {
	if g.removeErr != nil {
		return g.removeErr
	}
	delete(g.members, u)
	g.removes = append(g.removes, u)
	return nil
}

func (g *fakeGroup) sorted() []string {
	var out []string
	for m := range g.members {
		out = append(out, m)
	}
	sort.Strings(out)
	return out
}

// fakeRecord is an in-memory record of the accounts the agent added.
type fakeRecord struct {
	names   []string
	loadErr error
	saveErr error
	saves   int
}

func (r *fakeRecord) Load() ([]string, error) {
	if r.loadErr != nil {
		return nil, r.loadErr
	}
	return append([]string(nil), r.names...), nil
}

func (r *fakeRecord) Save(names []string) error {
	r.saves++
	if r.saveErr != nil {
		return r.saveErr
	}
	r.names = append([]string(nil), names...)
	return nil
}

// fakeClock is a settable time source for RemovalConfirmation.
type fakeClock struct{ now time.Time }

func (c *fakeClock) Now() time.Time          { return c.now }
func (c *fakeClock) advance(d time.Duration) { c.now = c.now.Add(d) }
func newFakeClock() *fakeClock               { return &fakeClock{now: time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)} }
func newTestConfirmation(c *fakeClock) *RemovalConfirmation {
	return &RemovalConfirmation{MinInterval: IPCGroupRemovalConfirmInterval, Now: c.Now}
}

// reconcileConfirmed runs the reconcile twice, IPCGroupRemovalConfirmInterval
// apart, as the daemon would on two later session events, and returns the
// second result: a removal needs the same complete answer on both.
func reconcileConfirmed(t *testing.T, sys GraphicalSessionSystem, g IPCGroupMembers, r AddedMemberRecord) IPCGroupReconcileResult {
	t.Helper()
	clock := newFakeClock()
	confirm := newTestConfirmation(clock)
	first, err := ReconcileIPCGroupMembers(sys, g, r, confirm)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Removed) != 0 {
		t.Fatalf("first reconcile removed %q; a removal needs a second, confirming answer", first.Removed)
	}
	clock.advance(IPCGroupRemovalConfirmInterval)
	res, err := ReconcileIPCGroupMembers(sys, g, r, confirm)
	if err != nil {
		t.Fatal(err)
	}
	res.Added = append(first.Added, res.Added...)
	res.Warnings = append(first.Warnings, res.Warnings...)
	return res
}

func TestReconcileIPCGroupMembers(t *testing.T) {
	oneSession := fakeSessionSystem{ownerUID: 501, state: scutilOneSession, usernames: testUsernames}
	loginScreen := fakeSessionSystem{ownerUID: 0, state: scutilLoginScreen, usernames: testUsernames}
	incomplete := fakeSessionSystem{ownerUID: 501, stateErr: errors.New("scutil failed"), usernames: testUsernames}

	t.Run("adds a session owner and records the addition", func(t *testing.T) {
		g, r := newFakeGroup(), &fakeRecord{}
		res := reconcileConfirmed(t, oneSession, g, r)
		if !reflect.DeepEqual(res.Added, []string{"alice"}) {
			t.Fatalf("Added = %q", res.Added)
		}
		if !reflect.DeepEqual(r.names, []string{"alice"}) {
			t.Fatalf("record = %q, want [alice]", r.names)
		}
	})

	// When the membership could not be read before the append, the account
	// may already have been a member an administrator added: it is reported
	// as added (so its helpers restart with the group) but never recorded, so
	// no later reconcile removes it on the record's say-so.
	t.Run("an addition whose earlier membership was not read is not recorded", func(t *testing.T) {
		for _, already := range []bool{false, true} {
			g, r := newFakeGroup(), &fakeRecord{}
			if already {
				g.members["alice"] = true
			}
			g.priorUnread = true
			res, err := ReconcileIPCGroupMembers(oneSession, g, r, newTestConfirmation(newFakeClock()))
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(res.Added, []string{"alice"}) {
				t.Fatalf("already=%v: Added = %q, want [alice]", already, res.Added)
			}
			if len(r.names) != 0 || r.saves != 0 {
				t.Fatalf("already=%v: record = %q after %d saves, want nothing recorded", already, r.names, r.saves)
			}
		}
	})

	t.Run("an account without a session is not added", func(t *testing.T) {
		g, r := newFakeGroup(), &fakeRecord{}
		reconcileConfirmed(t, oneSession, g, r)
		if g.members["sshuser"] {
			t.Fatal("sshuser was added without a graphical session")
		}
	})

	t.Run("an existing member the agent did not add is not recorded", func(t *testing.T) {
		g, r := newFakeGroup("alice"), &fakeRecord{}
		res := reconcileConfirmed(t, oneSession, g, r)
		if len(res.Added) != 0 || len(r.names) != 0 {
			t.Fatalf("Added = %q, record = %q; want both empty", res.Added, r.names)
		}
	})

	t.Run("a recorded member with no session is removed and dropped from the record", func(t *testing.T) {
		g, r := newFakeGroup("alice", "sshuser"), &fakeRecord{names: []string{"alice", "sshuser"}}
		res := reconcileConfirmed(t, oneSession, g, r)
		if !reflect.DeepEqual(res.Removed, []string{"sshuser"}) {
			t.Fatalf("Removed = %q, want [sshuser]", res.Removed)
		}
		if !reflect.DeepEqual(g.sorted(), []string{"alice"}) {
			t.Fatalf("members = %q, want [alice]", g.sorted())
		}
		if !reflect.DeepEqual(r.names, []string{"alice"}) {
			t.Fatalf("record = %q, want [alice]", r.names)
		}
	})

	t.Run("a member the agent did not add is never removed", func(t *testing.T) {
		g, r := newFakeGroup("alice", "itadmin"), &fakeRecord{names: []string{"alice"}}
		res := reconcileConfirmed(t, oneSession, g, r)
		if len(res.Removed) != 0 || !g.members["itadmin"] {
			t.Fatalf("Removed = %q, members = %q; itadmin must stay", res.Removed, g.sorted())
		}
	})

	t.Run("at the login screen every recorded member is removed", func(t *testing.T) {
		g, r := newFakeGroup("alice", "bob"), &fakeRecord{names: []string{"alice", "bob"}}
		res := reconcileConfirmed(t, loginScreen, g, r)
		if !reflect.DeepEqual(res.Removed, []string{"alice", "bob"}) {
			t.Fatalf("Removed = %q, want [alice bob]", res.Removed)
		}
		if len(r.names) != 0 {
			t.Fatalf("record = %q, want empty", r.names)
		}
	})

	t.Run("an incomplete session answer adds but never removes", func(t *testing.T) {
		g, r := newFakeGroup("bob"), &fakeRecord{names: []string{"bob"}}
		res := reconcileConfirmed(t, incomplete, g, r)
		if len(res.Removed) != 0 || !g.members["bob"] {
			t.Fatalf("Removed = %q; a background session owner must not be removed on an incomplete answer", res.Removed)
		}
		if !g.members["alice"] {
			t.Fatal("console owner alice was not added")
		}
		if !reflect.DeepEqual(r.names, []string{"alice", "bob"}) {
			t.Fatalf("record = %q, want [alice bob]", r.names)
		}
	})

	t.Run("an unreadable record adds but neither removes nor overwrites it", func(t *testing.T) {
		g, r := newFakeGroup("sshuser"), &fakeRecord{loadErr: errors.New("corrupt")}
		res := reconcileConfirmed(t, oneSession, g, r)
		if !g.members["alice"] || !g.members["sshuser"] {
			t.Fatalf("members = %q, want alice added and sshuser kept", g.sorted())
		}
		if r.saves != 0 {
			t.Fatal("record was overwritten after it could not be read")
		}
		if len(res.Warnings) == 0 {
			t.Fatal("want a warning for the unreadable record")
		}
	})

	t.Run("a recorded name that is no longer a member is dropped without a removal", func(t *testing.T) {
		g, r := newFakeGroup("alice"), &fakeRecord{names: []string{"alice", "gone"}}
		res := reconcileConfirmed(t, oneSession, g, r)
		if len(g.removes) != 0 || len(res.Removed) != 0 {
			t.Fatalf("removes = %q, want none", g.removes)
		}
		if !reflect.DeepEqual(r.names, []string{"alice"}) {
			t.Fatalf("record = %q, want [alice]", r.names)
		}
	})

	t.Run("a failed removal keeps the name recorded so it is retried", func(t *testing.T) {
		g, r := newFakeGroup("alice", "sshuser"), &fakeRecord{names: []string{"alice", "sshuser"}}
		g.removeErr = errors.New("dscl failed")
		res := reconcileConfirmed(t, oneSession, g, r)
		if len(res.Warnings) == 0 {
			t.Fatal("want a warning for the failed removal")
		}
		if !reflect.DeepEqual(r.names, []string{"alice", "sshuser"}) {
			t.Fatalf("record = %q, want [alice sshuser]", r.names)
		}
	})

	t.Run("a session query failure changes nothing", func(t *testing.T) {
		sys := fakeSessionSystem{ownerErr: errors.New("x"), stateErr: errors.New("y"), usernames: testUsernames}
		g, r := newFakeGroup("sshuser"), &fakeRecord{names: []string{"sshuser"}}
		if _, err := ReconcileIPCGroupMembers(sys, g, r, newTestConfirmation(newFakeClock())); err == nil {
			t.Fatal("want error")
		}
		if len(g.adds) != 0 || len(g.removes) != 0 || r.saves != 0 {
			t.Fatalf("adds = %q removes = %q saves = %d; want no change", g.adds, g.removes, r.saves)
		}
	})
}

// A removal is the dangerous half of the reconcile: it needs the same complete
// answer, without the account, on two consecutive reconciles at least
// IPCGroupRemovalConfirmInterval apart. Anything in between that is not such
// an answer starts the wait again. Additions are never delayed.
func TestReconcileRemovalNeedsTwoCompleteAnswers(t *testing.T) {
	oneSession := fakeSessionSystem{ownerUID: 501, state: scutilOneSession, usernames: testUsernames}
	incomplete := fakeSessionSystem{ownerUID: 501, stateErr: errors.New("scutil failed"), usernames: testUsernames}
	failing := fakeSessionSystem{ownerErr: errors.New("x"), stateErr: errors.New("y"), usernames: testUsernames}
	withSSHUser := fakeSessionSystem{ownerUID: 501, usernames: testUsernames, state: strings.Replace(scutilTwoSessions,
		"kCGSSessionUserIDKey : 502", "kCGSSessionUserIDKey : 777", 1)}

	type step struct {
		after       time.Duration
		sys         GraphicalSessionSystem
		wantRemoved bool
		wantWaiting bool
	}
	run := func(t *testing.T, steps []step) {
		t.Helper()
		clock := newFakeClock()
		confirm := newTestConfirmation(clock)
		g, r := newFakeGroup("alice", "sshuser"), &fakeRecord{names: []string{"alice", "sshuser"}}
		for i, st := range steps {
			clock.advance(st.after)
			res, _ := ReconcileIPCGroupMembers(st.sys, g, r, confirm)
			removed := len(res.Removed) == 1 && res.Removed[0] == "sshuser"
			if removed != st.wantRemoved || (!st.wantRemoved && !g.members["sshuser"]) {
				t.Fatalf("step %d: Removed = %q, members = %q; want removed = %v", i, res.Removed, g.sorted(), st.wantRemoved)
			}
			waiting := reflect.DeepEqual(res.AwaitingRemoval, []string{"sshuser"})
			if waiting != st.wantWaiting {
				t.Fatalf("step %d: AwaitingRemoval = %q, want waiting = %v", i, res.AwaitingRemoval, st.wantWaiting)
			}
			if !g.members["alice"] {
				t.Fatalf("step %d: alice, who is signed in, lost membership", i)
			}
		}
	}
	interval := IPCGroupRemovalConfirmInterval

	t.Run("the first complete answer removes nobody", func(t *testing.T) {
		run(t, []step{{0, oneSession, false, true}})
	})
	t.Run("a second answer sooner than the interval removes nobody", func(t *testing.T) {
		run(t, []step{{0, oneSession, false, true}, {interval / 2, oneSession, false, true}, {interval / 2, oneSession, true, false}})
	})
	t.Run("a second complete answer after the interval removes", func(t *testing.T) {
		run(t, []step{{0, oneSession, false, true}, {interval, oneSession, true, false}})
	})
	t.Run("an incomplete answer in between starts the wait again", func(t *testing.T) {
		run(t, []step{{0, oneSession, false, true}, {interval, incomplete, false, false}, {interval, oneSession, false, true}, {interval, oneSession, true, false}})
	})
	t.Run("a failed read in between starts the wait again", func(t *testing.T) {
		run(t, []step{{0, oneSession, false, true}, {interval, failing, false, false}, {interval, oneSession, false, true}, {interval, oneSession, true, false}})
	})
	t.Run("the account seen signed in between starts the wait again", func(t *testing.T) {
		run(t, []step{{0, oneSession, false, true}, {interval, withSSHUser, false, false}, {interval, oneSession, false, true}, {interval, oneSession, true, false}})
	})
	t.Run("an unreadable record in between starts the wait again", func(t *testing.T) {
		clock := newFakeClock()
		confirm := newTestConfirmation(clock)
		g, r := newFakeGroup("alice", "sshuser"), &fakeRecord{names: []string{"alice", "sshuser"}}
		if res, _ := ReconcileIPCGroupMembers(oneSession, g, r, confirm); len(res.Removed) != 0 {
			t.Fatalf("Removed = %q", res.Removed)
		}
		clock.advance(interval)
		r.loadErr = errors.New("corrupt")
		if res, _ := ReconcileIPCGroupMembers(oneSession, g, r, confirm); len(res.Removed) != 0 {
			t.Fatalf("Removed = %q", res.Removed)
		}
		clock.advance(interval)
		r.loadErr = nil
		if res, _ := ReconcileIPCGroupMembers(oneSession, g, r, confirm); len(res.Removed) != 0 {
			t.Fatalf("Removed = %q after the record became readable again; want a fresh wait", res.Removed)
		}
	})
	t.Run("without a confirmation store nothing is ever removed", func(t *testing.T) {
		g, r := newFakeGroup("alice", "sshuser"), &fakeRecord{names: []string{"alice", "sshuser"}}
		for i := range 3 {
			res, err := ReconcileIPCGroupMembers(oneSession, g, r, nil)
			if err != nil {
				t.Fatal(err)
			}
			if len(res.Removed) != 0 || !g.members["sshuser"] {
				t.Fatalf("call %d removed %q", i, res.Removed)
			}
		}
	})
	t.Run("an addition is never delayed", func(t *testing.T) {
		g, r := newFakeGroup(), &fakeRecord{}
		res, err := ReconcileIPCGroupMembers(oneSession, g, r, newTestConfirmation(newFakeClock()))
		if err != nil || !reflect.DeepEqual(res.Added, []string{"alice"}) {
			t.Fatalf("Added = %q, err = %v; want [alice] on the first reconcile", res.Added, err)
		}
	})
}

func TestFileAddedMemberRecord(t *testing.T) {
	if runtime.GOOS == "windows" {
		// The agent keeps this record only on macOS and Linux; its trust check
		// reads Unix permission bits, which Windows does not have.
		t.Skip("macOS and Linux only")
	}
	dir := t.TempDir()
	rec := fileAddedMemberRecord{path: filepath.Join(dir, "added")}

	names, err := rec.Load()
	if err != nil || len(names) != 0 {
		t.Fatalf("missing file: names = %q, err = %v; want empty, nil", names, err)
	}

	if err := rec.Save([]string{"bob", "alice"}); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(rec.path)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("record mode = %#o, want 0600", perm)
	}

	// The installers append one name per line and may repeat a name; lines
	// that could never be a valid account are ignored.
	f, err := os.OpenFile(rec.path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString("alice\n\n-flag\nwith space\ncarol\n"); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	names, err = rec.Load()
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"alice", "bob", "carol"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("names = %q, want %q", names, want)
	}

	// Directory-shaped names survive a save and a load unchanged, including
	// one that ends in a non-breaking space.
	real := []string{"jos\u00e9", "o'brien", "x\u00a0", "\u7530\u4e2d"}
	if err := rec.Save(real); err != nil {
		t.Fatal(err)
	}
	names, err = rec.Load()
	if err != nil {
		t.Fatal(err)
	}
	want := append([]string(nil), real...)
	sort.Strings(want)
	if !reflect.DeepEqual(names, want) {
		t.Fatalf("names = %q, want %q", names, want)
	}
}

// A record anyone but the agent could have written must not decide removals:
// Load refuses it, and ReconcileIPCGroupMembers then only adds.
func TestFileAddedMemberRecordRefusesAnUntrustedFile(t *testing.T) {
	t.Run("group or world writable", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "added")
		if err := os.WriteFile(path, []byte("itadmin\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, 0o620); err != nil {
			t.Fatal(err)
		}
		if _, err := (fileAddedMemberRecord{path: path}).Load(); err == nil {
			t.Fatal("want an error for a group-writable record")
		}
	})
	t.Run("hard link", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "elsewhere")
		if err := os.WriteFile(target, []byte("itadmin\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "added")
		if err := os.Link(target, path); err != nil {
			t.Skipf("link: %v", err)
		}
		if _, err := (fileAddedMemberRecord{path: path}).Load(); err == nil {
			t.Fatal("want an error for a record with more than one link")
		}
	})
	t.Run("symlink", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "elsewhere")
		if err := os.WriteFile(target, []byte("itadmin\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "added")
		if err := os.Symlink(target, path); err != nil {
			t.Skipf("symlink: %v", err)
		}
		if _, err := (fileAddedMemberRecord{path: path}).Load(); err == nil {
			t.Fatal("want an error for a symlinked record")
		}
	})
}

func TestRemoveGroupMemberViaDscl(t *testing.T) {
	t.Run("removes and verifies", func(t *testing.T) {
		members := "GroupMembership: alice sshuser"
		var calls [][]string
		run := func(args []string) (string, error) {
			calls = append(calls, args)
			if len(args) >= 2 && args[1] == "-delete" {
				members = "GroupMembership: alice"
			}
			return members, nil
		}
		if err := removeGroupMemberViaDscl(run, "breeze", "sshuser"); err != nil {
			t.Fatal(err)
		}
		want := []string{".", "-delete", "/Groups/breeze", "GroupMembership", "sshuser"}
		found := false
		for _, c := range calls {
			if reflect.DeepEqual(c, want) {
				found = true
			}
		}
		if !found {
			t.Fatalf("calls = %q, want one %q", calls, want)
		}
	})

	t.Run("a removal that did not take is an error", func(t *testing.T) {
		run := func(args []string) (string, error) { return "GroupMembership: alice sshuser", nil }
		if err := removeGroupMemberViaDscl(run, "breeze", "sshuser"); err == nil {
			t.Fatal("want error when the member is still present after delete")
		}
	})

	t.Run("an invalid username never reaches dscl", func(t *testing.T) {
		run := func(args []string) (string, error) {
			t.Fatalf("dscl called with %q", args)
			return "", nil
		}
		if err := removeGroupMemberViaDscl(run, "breeze", "-x"); err == nil {
			t.Fatal("want error")
		}
	})
}

func TestIsGroupMemberViaDscl(t *testing.T) {
	run := func(args []string) (string, error) { return "GroupMembership: alice jingxie", nil }
	for _, tc := range []struct {
		user string
		want bool
	}{{"alice", true}, {"jing", false}, {"bob", false}} {
		got, err := isGroupMemberViaDscl(run, "breeze", tc.user)
		if err != nil || got != tc.want {
			t.Errorf("isGroupMemberViaDscl(%q) = %v, %v; want %v, nil", tc.user, got, err, tc.want)
		}
	}
	if _, err := isGroupMemberViaDscl(run, "breeze", "-x"); err == nil {
		t.Error("want an error for an invalid username")
	}
	failing := func(args []string) (string, error) { return "", errors.New("dscl failed") }
	if _, err := isGroupMemberViaDscl(failing, "breeze", "alice"); err == nil {
		t.Error("want the read error passed through")
	}
}
