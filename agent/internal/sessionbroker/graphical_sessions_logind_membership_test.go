package sessionbroker

import (
	"errors"
	"maps"
	"reflect"
	"sort"
	"testing"
	"time"
)

// On Linux a login's groups are fixed when the login starts, and the agent
// sees the login only after that. What matters to a desktop user is therefore
// whether the account is a breeze group member at the moment each login
// starts. These tests drive the reconcile the way the daemon does (at agent
// start, on every login and logout, and at the follow-up time it asks for) and
// sample membership at the start of every login.

// linuxDesktopHost is one simulated machine: its sessions, its group, the
// record of added members, and the agent process's removal confirmation.
type linuxDesktopHost struct {
	t       *testing.T
	clock   *fakeClock
	sys     *fakeLogindSystem
	group   *fakeGroup
	record  *fakeRecord
	confirm *RemovalConfirmation
}

func newLinuxDesktopHost(t *testing.T) *linuxDesktopHost {
	clock := newFakeClock()
	return &linuxDesktopHost{
		t:       t,
		clock:   clock,
		sys:     &fakeLogindSystem{},
		group:   newFakeGroup(),
		record:  &fakeRecord{},
		confirm: newTestConfirmation(clock),
	}
}

// reconcile runs one reconcile, then every follow-up the daemon would
// schedule (IPCGroupRemovalConfirmInterval later while a removal waits),
// with the sessions unchanged.
func (h *linuxDesktopHost) reconcile() {
	h.t.Helper()
	for range 4 {
		res, err := ReconcileLinuxIPCGroupMembers(h.sys, DefaultGraphicalLoginServices, h.group, h.record, h.confirm)
		if err != nil {
			h.t.Fatal(err)
		}
		if len(res.AwaitingRemoval) == 0 {
			return
		}
		h.clock.advance(IPCGroupRemovalConfirmInterval)
	}
}

// login starts a graphical login for alice and reports whether alice was a
// member when it started, before the agent saw the new session.
func (h *linuxDesktopHost) login() bool {
	h.t.Helper()
	member := h.group.members["alice"]
	h.sys.sessions = []logindSession{gnomeWayland}
	h.reconcile()
	return member
}

func (h *linuxDesktopHost) logout() {
	h.t.Helper()
	h.sys.sessions = nil
	h.reconcile()
}

// reboot starts a new agent process: the record survives, the in-memory
// confirmation does not, and the agent reconciles at start before anyone
// logs in.
func (h *linuxDesktopHost) reboot() {
	h.t.Helper()
	h.sys.sessions = nil
	h.confirm = newTestConfirmation(h.clock)
	h.reconcile()
}

func TestLinuxMembershipAtTheStartOfEachLogin(t *testing.T) {
	t.Run("a user who logs out every night is a member at the start of every later login", func(t *testing.T) {
		h := newLinuxDesktopHost(t)
		var atStart []bool
		for range 3 {
			atStart = append(atStart, h.login())
			h.clock.advance(8 * time.Hour)
			h.logout()
			h.clock.advance(16 * time.Hour)
		}
		// The first login cannot have the group: the agent adds the account
		// only once it sees that login. Every later one must.
		if want := []bool{false, true, true}; !reflect.DeepEqual(atStart, want) {
			t.Fatalf("member at the start of each login = %v, want %v", atStart, want)
		}
	})

	t.Run("a user is a member at the first login after a reboot", func(t *testing.T) {
		h := newLinuxDesktopHost(t)
		h.login()
		h.logout()
		h.reboot()
		h.clock.advance(10 * time.Minute)
		if !h.login() {
			t.Fatal("not a member when the user logged in after the reboot")
		}
	})
}

func TestLinuxRecordedMemberRemovedOnlyWhenTheAccountIsGone(t *testing.T) {
	t.Run("an account that still exists stays a member with no session", func(t *testing.T) {
		g := newFakeGroup("bob")
		r := &fakeRecord{names: []string{"bob"}}
		_, second := reconcileLinuxTwice(t, &fakeLogindSystem{}, g, r)
		if len(second.Removed) != 0 || !reflect.DeepEqual(g.sorted(), []string{"bob"}) || !reflect.DeepEqual(r.names, []string{"bob"}) {
			t.Fatalf("removed %q; group %q, record %q", second.Removed, g.sorted(), r.names)
		}
	})

	t.Run("an account that no longer exists is removed after two answers", func(t *testing.T) {
		g := newFakeGroup("alice", "gone")
		r := &fakeRecord{names: []string{"alice", "gone"}}
		first, second := reconcileLinuxTwiceApart(t, &fakeLogindSystem{}, g, r, IPCGroupAccountGoneConfirmInterval)
		if len(first.Removed) != 0 || !reflect.DeepEqual(first.AwaitingRemoval, []string{"gone"}) {
			t.Fatalf("first: removed %q, awaiting %q", first.Removed, first.AwaitingRemoval)
		}
		if !reflect.DeepEqual(second.Removed, []string{"gone"}) {
			t.Fatalf("second removed %q, want gone", second.Removed)
		}
		if !reflect.DeepEqual(g.sorted(), []string{"alice"}) || !reflect.DeepEqual(r.names, []string{"alice"}) {
			t.Fatalf("group = %q, record = %q", g.sorted(), r.names)
		}
	})

	t.Run("a failed account lookup removes nobody", func(t *testing.T) {
		g := newFakeGroup("gone")
		r := &fakeRecord{names: []string{"gone"}}
		_, second := reconcileLinuxTwice(t, &fakeLogindSystem{uidErr: errors.New("nss timeout")}, g, r)
		if len(second.Removed) != 0 || !reflect.DeepEqual(r.names, []string{"gone"}) {
			t.Fatalf("removed %q after a failed lookup", second.Removed)
		}
	})

	t.Run("an account found again before the second answer is kept", func(t *testing.T) {
		g := newFakeGroup("gone")
		r := &fakeRecord{names: []string{"gone"}}
		sys := &fakeLogindSystem{}
		clock := newFakeClock()
		confirm := newTestConfirmation(clock)
		var removed []string
		step := func() {
			res, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, g, r, confirm)
			if err != nil {
				t.Fatal(err)
			}
			removed = append(removed, res.Removed...)
		}
		step()
		// The directory answers for it again (it was briefly unreachable).
		sys.names = map[int]string{1000: "alice", 1010: "gone"}
		clock.advance(IPCGroupRemovalConfirmInterval)
		step()
		sys.names = nil
		clock.advance(IPCGroupRemovalConfirmInterval)
		step()
		if len(removed) != 0 {
			t.Fatalf("removed %q although a lookup in between found the account", removed)
		}
	})
}

// A session owner whose name answers with another uid is refused, but that
// is a confirmed answer, not a failed lookup: a recorded account that is gone
// is still removed, and so is the owner's own recorded grant, which the
// account now answering for that name would hold.
func TestLinuxNameResolvingToAnotherUIDDoesNotBlockRevocation(t *testing.T) {
	g := newFakeGroup("alice", "gone")
	r := &fakeAccountRecord{accounts: map[string]int{"alice": 1000, "gone": 1010}}
	sys := &fakeLogindSystem{sessions: []logindSession{gnomeWayland}, uidFor: map[string]int{"alice": 1001}}
	removed := reconcileLinuxOver(t, sys, g, r, 0, IPCGroupAccountGoneConfirmInterval, 2*IPCGroupAccountGoneConfirmInterval)
	sort.Strings(removed)
	if !reflect.DeepEqual(removed, []string{"alice", "gone"}) {
		t.Fatalf("removed %q, want [alice gone]", removed)
	}
	if len(g.sorted()) != 0 {
		t.Fatalf("group = %q, want empty", g.sorted())
	}
}

// fakeAccountRecord is an in-memory record that keeps uids, as the Linux
// record file does.
type fakeAccountRecord struct {
	accounts map[string]int
	saves    int
}

func (r *fakeAccountRecord) LoadAccounts() (map[string]int, error) {
	out := map[string]int{}
	maps.Copy(out, r.accounts)
	return out, nil
}

func (r *fakeAccountRecord) SaveAccounts(accounts map[string]int) error {
	r.saves++
	r.accounts = map[string]int{}
	maps.Copy(r.accounts, accounts)
	return nil
}

func (r *fakeAccountRecord) Load() ([]string, error) {
	a, _ := r.LoadAccounts()
	names := make([]string, 0, len(a))
	for k := range a {
		names = append(names, k)
	}
	sort.Strings(names)
	return names, nil
}

func (r *fakeAccountRecord) Save(names []string) error {
	a := map[string]int{}
	for _, n := range names {
		a[n] = uidUnknown
	}
	return r.SaveAccounts(a)
}

// reconcileLinuxOver runs the Linux reconcile at each offset from a fixed
// start, with the sessions unchanged, and returns every account removed.
func reconcileLinuxOver(t *testing.T, sys *fakeLogindSystem, g IPCGroupMembers, r AddedMemberRecord, offsets ...time.Duration) []string {
	t.Helper()
	clock := newFakeClock()
	start := clock.now
	confirm := newTestConfirmation(clock)
	var removed []string
	for _, off := range offsets {
		clock.now = start.Add(off)
		res, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, g, r, confirm)
		if err != nil {
			t.Fatal(err)
		}
		removed = append(removed, res.Removed...)
	}
	return removed
}

func TestLinuxRecordKeepsTheAccountsUID(t *testing.T) {
	t.Run("an added account is recorded with its uid", func(t *testing.T) {
		g := newFakeGroup()
		r := &fakeAccountRecord{}
		sys := &fakeLogindSystem{sessions: []logindSession{gnomeWayland}}
		if _, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, g, r, nil); err != nil {
			t.Fatal(err)
		}
		if want := map[string]int{"alice": 1000}; !reflect.DeepEqual(r.accounts, want) {
			t.Fatalf("record = %v, want %v", r.accounts, want)
		}
	})

	t.Run("a recorded name that now belongs to another uid is not kept", func(t *testing.T) {
		g := newFakeGroup("alice")
		r := &fakeAccountRecord{accounts: map[string]int{"alice": 1000}}
		// alice was deleted and a new account was created under the same
		// name with another uid; it has no graphical session.
		sys := &fakeLogindSystem{names: map[int]string{2000: "alice"}}
		removed := reconcileLinuxOver(t, sys, g, r, 0, IPCGroupRemovalConfirmInterval)
		if !reflect.DeepEqual(removed, []string{"alice"}) {
			t.Fatalf("removed %q, want alice", removed)
		}
		if g.members["alice"] || len(r.accounts) != 0 {
			t.Fatalf("group = %q, record = %v", g.sorted(), r.accounts)
		}
	})

	t.Run("a re-created account that qualifies itself is kept and recorded with its new uid", func(t *testing.T) {
		g := newFakeGroup("alice")
		r := &fakeAccountRecord{accounts: map[string]int{"alice": 1000}}
		sys := &fakeLogindSystem{
			names:    map[int]string{2000: "alice"},
			sessions: []logindSession{{id: "2", uid: "2000", typ: "wayland", class: "user", remote: "no", state: "active", service: "gdm-password"}},
		}
		removed := reconcileLinuxOver(t, sys, g, r, 0, IPCGroupRemovalConfirmInterval)
		if len(removed) != 0 || !g.members["alice"] {
			t.Fatalf("removed %q, group %q", removed, g.sorted())
		}
		if want := map[string]int{"alice": 2000}; !reflect.DeepEqual(r.accounts, want) {
			t.Fatalf("record = %v, want %v", r.accounts, want)
		}
	})

	t.Run("an account whose uid is unchanged stays", func(t *testing.T) {
		g := newFakeGroup("bob")
		r := &fakeAccountRecord{accounts: map[string]int{"bob": 1001}}
		removed := reconcileLinuxOver(t, &fakeLogindSystem{}, g, r, 0, IPCGroupRemovalConfirmInterval, time.Hour)
		if len(removed) != 0 || !reflect.DeepEqual(r.accounts, map[string]int{"bob": 1001}) {
			t.Fatalf("removed %q, record %v", removed, r.accounts)
		}
	})

	t.Run("a name recorded without a uid is kept while it exists and gets its uid when it qualifies", func(t *testing.T) {
		g := newFakeGroup("alice")
		r := &fakeAccountRecord{accounts: map[string]int{"alice": uidUnknown}}
		sys := &fakeLogindSystem{}
		if removed := reconcileLinuxOver(t, sys, g, r, 0, IPCGroupRemovalConfirmInterval); len(removed) != 0 {
			t.Fatalf("removed %q", removed)
		}
		sys.sessions = []logindSession{gnomeWayland}
		reconcileLinuxOver(t, sys, g, r, 0)
		if want := map[string]int{"alice": 1000}; !reflect.DeepEqual(r.accounts, want) {
			t.Fatalf("record = %v, want %v", r.accounts, want)
		}
	})
}

// A directory account that cannot be found may be gone, or the directory may
// be unreachable: getent answers "not found" (exit 2) for both. Removal on
// that answer therefore waits IPCGroupAccountGoneConfirmInterval, and any
// answer in between that finds the account starts the wait again.
func TestLinuxAccountNotFoundWaitsLonger(t *testing.T) {
	t.Run("not-found answers during a short outage remove nobody", func(t *testing.T) {
		g := newFakeGroup("diruser")
		r := &fakeAccountRecord{accounts: map[string]int{"diruser": 1010}}
		removed := reconcileLinuxOver(t, &fakeLogindSystem{}, g, r,
			0, IPCGroupRemovalConfirmInterval, 10*time.Minute, 6*time.Hour, 23*time.Hour)
		if len(removed) != 0 || !g.members["diruser"] {
			t.Fatalf("removed %q within %v of the first not-found answer", removed, IPCGroupAccountGoneConfirmInterval)
		}
	})

	t.Run("an account still not found after the long wait is removed", func(t *testing.T) {
		g := newFakeGroup("diruser")
		r := &fakeAccountRecord{accounts: map[string]int{"diruser": 1010}}
		removed := reconcileLinuxOver(t, &fakeLogindSystem{}, g, r, 0, time.Hour, IPCGroupAccountGoneConfirmInterval)
		if !reflect.DeepEqual(removed, []string{"diruser"}) {
			t.Fatalf("removed %q, want diruser", removed)
		}
	})

	t.Run("an answer that finds the account starts the wait again", func(t *testing.T) {
		g := newFakeGroup("diruser")
		r := &fakeAccountRecord{accounts: map[string]int{"diruser": 1010}}
		sys := &fakeLogindSystem{}
		clock := newFakeClock()
		start := clock.now
		confirm := newTestConfirmation(clock)
		var removed []string
		at := func(off time.Duration, found bool) {
			clock.now = start.Add(off)
			sys.names = nil
			if found {
				sys.names = map[int]string{1000: "alice", 1010: "diruser"}
			}
			res, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, g, r, confirm)
			if err != nil {
				t.Fatal(err)
			}
			removed = append(removed, res.Removed...)
		}
		at(0, false)
		at(20*time.Hour, true) // the directory answers again
		at(21*time.Hour, false)
		at(IPCGroupAccountGoneConfirmInterval+time.Hour, false)
		if len(removed) != 0 {
			t.Fatalf("removed %q although a lookup in between found the account", removed)
		}
		at(21*time.Hour+IPCGroupAccountGoneConfirmInterval, false)
		if !reflect.DeepEqual(removed, []string{"diruser"}) {
			t.Fatalf("removed %q, want diruser once the wait passed again", removed)
		}
	})
}
