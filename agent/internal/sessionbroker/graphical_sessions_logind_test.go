package sessionbroker

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// Tests for the Linux rule: an account joins the breeze group only while
// systemd-logind reports that it owns a graphical user session. Every system
// answer is a fake; nothing here runs loginctl or edits a group.

// logindSession is one fake logind session, rendered as loginctl prints it.
type logindSession struct {
	id, uid, typ, class, remote, state, service string
	// listUID overrides the UID column of list-sessions when set.
	listUID string
	// extra is appended to the show-session output verbatim.
	extra string
	// showErr makes show-session fail for this session.
	showErr error
	// raw replaces the whole show-session output when set.
	raw string
}

func (s logindSession) listLine(name string) string {
	uid := s.uid
	if s.listUID != "" {
		uid = s.listUID
	}
	return fmt.Sprintf("%6s %5s %-8s seat0 tty2", s.id, uid, name)
}

func (s logindSession) show() string {
	if s.raw != "" {
		return s.raw
	}
	// loginctl prints properties in its own order, not the order asked for.
	out := fmt.Sprintf("Id=%s\nUser=%s\nService=%s\nType=%s\nClass=%s\nRemote=%s\nState=%s\n",
		s.id, s.uid, s.service, s.typ, s.class, s.remote, s.state)
	return out + s.extra
}

type fakeLogindSystem struct {
	sessions []logindSession
	// list replaces the generated list-sessions output when non-empty.
	list    string
	listErr error
	names   map[int]string
	nameErr map[int]error
	uidErr  error
	// uidFor overrides the uid a name resolves to (two account sources
	// answering for the same name with different uids).
	uidFor map[string]int
	// mu guards showed: an answer queries its sessions concurrently.
	mu     sync.Mutex
	showed []string
}

func (f *fakeLogindSystem) ListSessions() (string, error) {
	if f.listErr != nil {
		return "", f.listErr
	}
	if f.list != "" {
		return f.list, nil
	}
	var b strings.Builder
	for _, s := range f.sessions {
		name := "user" + s.uid
		b.WriteString(s.listLine(name))
		b.WriteByte('\n')
	}
	return b.String(), nil
}

func (f *fakeLogindSystem) ShowSession(id string) (string, error) {
	f.mu.Lock()
	f.showed = append(f.showed, id)
	f.mu.Unlock()
	for _, s := range f.sessions {
		if s.id == id {
			if s.showErr != nil {
				return "", s.showErr
			}
			return s.show(), nil
		}
	}
	return "", errors.New("Failed to get session: No session '" + id + "' known")
}

func (f *fakeLogindSystem) names_() map[int]string {
	if f.names != nil {
		return f.names
	}
	return logindTestNames
}

func (f *fakeLogindSystem) UsernameForUID(uid int) (string, error) {
	if err := f.nameErr[uid]; err != nil {
		return "", err
	}
	if n, ok := f.names_()[uid]; ok {
		return n, nil
	}
	return "", fmt.Errorf("user: unknown userid %d", uid)
}

func (f *fakeLogindSystem) UIDForUsername(name string) (int, bool, error) {
	if f.uidErr != nil {
		return -1, false, f.uidErr
	}
	if uid, ok := f.uidFor[name]; ok {
		return uid, true, nil
	}
	for uid, n := range f.names_() {
		if n == name {
			return uid, true, nil
		}
	}
	return -1, false, nil
}

var logindTestNames = map[int]string{
	0:    "root",
	120:  "gdm",
	999:  "svc",
	1000: "alice",
	1001: "bob",
	1002: "carol",
	1003: "sshuser",
	1004: "consoleuser",
	1005: "jo x",
	1006: "a,b",
	1007: "o'brien$(id)",
}

// Real-shaped sessions.
var (
	gnomeWayland = logindSession{id: "2", uid: "1000", typ: "wayland", class: "user", remote: "no", state: "active", service: "gdm-password"}
	kdeX11       = logindSession{id: "5", uid: "1001", typ: "x11", class: "user", remote: "no", state: "online", service: "sddm"}
	sshLogin     = logindSession{id: "7", uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd"}
	sshX11Fwd    = logindSession{id: "8", uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd"}
	textConsole  = logindSession{id: "9", uid: "1004", typ: "tty", class: "user", remote: "no", state: "active", service: "login"}
	// The greeter's account is a system account in practice; a uid above
	// the floor makes the Class check what refuses it.
	gdmGreeter  = logindSession{id: "c1", uid: "1010", typ: "wayland", class: "greeter", remote: "no", state: "online", service: "gdm-launch-environment"}
	xrdpSession = logindSession{id: "11", uid: "1002", typ: "x11", class: "user", remote: "yes", state: "active", service: "xrdp-sesman"}
)

func TestResolveLogindSessionUsers(t *testing.T) {
	cases := []struct {
		name         string
		sys          *fakeLogindSystem
		wantUsers    []string
		wantComplete bool
		wantErr      error
		wantRefused  []int
	}{
		{name: "an SSH login is not added", sys: &fakeLogindSystem{sessions: []logindSession{sshLogin}}, wantComplete: true},
		{name: "an SSH login with display forwarding is not added", sys: &fakeLogindSystem{sessions: []logindSession{sshX11Fwd}}, wantComplete: true},
		{name: "an SSH login that claims a graphical type is not added", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "12", uid: "1003", typ: "x11", class: "user", remote: "yes", state: "active", service: "sshd"},
		}}, wantComplete: true},
		{name: "an SSH login from this machine that claims a graphical type is not added", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "13", uid: "1003", typ: "wayland", class: "user", remote: "no", state: "active", service: "sshd"},
		}}, wantComplete: true},
		{name: "a text-console login is not added", sys: &fakeLogindSystem{sessions: []logindSession{textConsole}}, wantComplete: true},
		{name: "a local graphical session is added", sys: &fakeLogindSystem{sessions: []logindSession{gnomeWayland}}, wantUsers: []string{"alice"}, wantComplete: true},
		{name: "two graphical sessions are both added", sys: &fakeLogindSystem{sessions: []logindSession{gnomeWayland, kdeX11, sshLogin}}, wantUsers: []string{"alice", "bob"}, wantComplete: true},
		{name: "one account with two graphical sessions is added once", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "3", uid: "1000", typ: "x11", class: "user", remote: "no", state: "online", service: "gdm-password"},
		}}, wantUsers: []string{"alice"}, wantComplete: true},
		{name: "a remote graphical login is added", sys: &fakeLogindSystem{sessions: []logindSession{xrdpSession}}, wantUsers: []string{"carol"}, wantComplete: true},
		{name: "a mir session is graphical", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "4", uid: "1001", typ: "mir", class: "user", remote: "no", state: "active", service: "lightdm"},
		}}, wantUsers: []string{"bob"}, wantComplete: true},
		{name: "a session still opening is added", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "4", uid: "1001", typ: "x11", class: "user", remote: "no", state: "opening", service: "lightdm"},
		}}, wantUsers: []string{"bob"}, wantComplete: true},
		{name: "the display manager's greeter is not added", sys: &fakeLogindSystem{sessions: []logindSession{gdmGreeter}}, wantComplete: true},
		{name: "a lock-screen session is not added", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "c2", uid: "1001", typ: "wayland", class: "lock-screen", remote: "no", state: "online", service: "gdm-launch-environment"},
		}}, wantComplete: true},
		{name: "a background session is not added", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "c3", uid: "1001", typ: "unspecified", class: "background", remote: "no", state: "online", service: "systemd-user"},
		}}, wantComplete: true},
		{name: "a graphical session that is closing is not added", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "2", uid: "1000", typ: "wayland", class: "user", remote: "no", state: "closing", service: "gdm-password"},
		}}, wantComplete: true},
		{name: "root and system accounts are not added", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "20", uid: "0", typ: "x11", class: "user", remote: "no", state: "active", service: "lightdm"},
			{id: "21", uid: "999", typ: "x11", class: "user", remote: "no", state: "online", service: "lightdm"},
		}}, wantComplete: true},
		{name: "no sessions at all", sys: &fakeLogindSystem{}, wantComplete: true},
		{name: "a session without a service is read but not added", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "2", raw: "Id=2\nUser=1000\nType=x11\nClass=user\nRemote=no\nState=active\n", uid: "1000"},
		}}, wantComplete: true},

		{name: "no login service", sys: &fakeLogindSystem{listErr: fmt.Errorf("loginctl: %w", ErrNoLoginService)}, wantErr: ErrNoLoginService},
		{name: "the session list cannot be read", sys: &fakeLogindSystem{listErr: errors.New("loginctl list-sessions: exit status 1")}, wantErr: errAny},

		// Malformed or partial output adds nobody and is never complete.
		{name: "a list line that is not a session adds nobody", sys: &fakeLogindSystem{
			sessions: []logindSession{gnomeWayland},
			list:     gnomeWayland.listLine("alice") + "\nFailed to connect to bus\n",
		}},
		{name: "a list line with a strange session id adds nobody", sys: &fakeLogindSystem{
			sessions: []logindSession{gnomeWayland},
			list:     gnomeWayland.listLine("alice") + "\n  2;x 1000 alice\n",
		}},
		{name: "a session listed twice adds nobody", sys: &fakeLogindSystem{
			sessions: []logindSession{gnomeWayland},
			list:     gnomeWayland.listLine("alice") + "\n" + gnomeWayland.listLine("alice") + "\n",
		}},
		{name: "a property repeated by a line break inside a value adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "7", uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd", extra: "Type=x11\n"},
		}}},
		{name: "a property the agent did not ask for adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "5", uid: "1001", typ: "x11", class: "user", remote: "no", state: "online", service: "sddm", extra: "Desktop=KDE\n"},
		}}},
		{name: "show-session output cut short adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "5", uid: "1001", raw: "Id=5\nUser=1001\nType=x11\n"},
		}}},
		{name: "a line that is not a property adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "5", uid: "1001", typ: "x11", class: "user", remote: "no", state: "online", service: "sddm", extra: "garbage\n"},
		}}},
		{name: "a value with unexpected characters adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "5", uid: "1001", typ: "x11 user", class: "user", remote: "no", state: "online", service: "sddm"},
		}}},
		{name: "an answer about another session adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "5", uid: "1001", raw: "Id=6\nUser=1001\nType=x11\nClass=user\nRemote=no\nState=online\nService=sddm\n"},
		}}},
		{name: "a session whose owner differs between the two answers adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "5", uid: "1001", listUID: "1002", typ: "x11", class: "user", remote: "no", state: "online", service: "sddm"},
		}}},
		{name: "a Remote value other than yes or no adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "2", uid: "1000", typ: "wayland", class: "user", remote: "maybe", state: "active", service: "gdm-password"},
		}}},
		{name: "a non-numeric owner adds nobody", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "2", uid: "alice", typ: "wayland", class: "user", remote: "no", state: "active", service: "gdm-password"},
		}}},

		// Failures that leave the rest of the answer usable for additions.
		{name: "a session that ended between the two reads is incomplete but others are added", sys: &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "5", uid: "1001", showErr: errors.New("exit status 1")},
		}}, wantUsers: []string{"alice"}},
		{name: "an owner whose name cannot be looked up is refused", sys: &fakeLogindSystem{
			sessions: []logindSession{gnomeWayland, kdeX11},
			nameErr:  map[int]error{1001: errors.New("nss timeout")},
		}, wantUsers: []string{"alice"}, wantRefused: []int{1001}},
		{name: "an owner whose name holds a space is refused", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "2", uid: "1005", typ: "x11", class: "user", remote: "no", state: "active", service: "lightdm"},
		}}, wantRefused: []int{1005}},
		{name: "an owner whose name holds a comma is refused", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "2", uid: "1006", typ: "x11", class: "user", remote: "no", state: "active", service: "lightdm"},
		}}, wantRefused: []int{1006}},
		{name: "an owner whose name holds shell characters is added as it is", sys: &fakeLogindSystem{sessions: []logindSession{
			{id: "2", uid: "1007", typ: "x11", class: "user", remote: "no", state: "active", service: "lightdm"},
		}}, wantUsers: []string{"o'brien$(id)"}, wantComplete: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ResolveLogindSessionUsers(tc.sys, DefaultGraphicalLoginServices)
			switch {
			case tc.wantErr == errAny:
				if err == nil {
					t.Fatal("want an error")
				}
				return
			case tc.wantErr != nil:
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v, want %v", err, tc.wantErr)
				}
				return
			case err != nil:
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got.Usernames, tc.wantUsers) {
				t.Errorf("users = %q, want %q", got.Usernames, tc.wantUsers)
			}
			if got.Complete != tc.wantComplete {
				t.Errorf("complete = %v, want %v", got.Complete, tc.wantComplete)
			}
			var refused []int
			for _, r := range got.Refused {
				refused = append(refused, r.UID)
				if n := logindTestNames[r.UID]; n != "" && strings.Contains(r.Reason, n) {
					t.Errorf("refusal reason %q contains the account name", r.Reason)
				}
			}
			if !reflect.DeepEqual(refused, tc.wantRefused) {
				t.Errorf("refused = %v, want %v", refused, tc.wantRefused)
			}
		})
	}
}

var errAny = errors.New("any error")

// The group is edited by name, so a session owner joins only when its name
// resolves back to the session's uid. Where two account sources answer for
// the same name with different uids, the name would put the other account in
// the group: the owner is refused and the answer is incomplete.
// The group is edited by name, so a session owner whose name does not resolve
// back to its uid is refused. A lookup that fails says nothing, so that answer
// is incomplete. A lookup that answers with another uid is a confirmed answer:
// the owner is refused but the answer stays complete, so a recorded grant for
// that name (now usable by the other account) can still be revoked.
func TestResolveLogindSessionUsersRequiresTheNameToResolveBack(t *testing.T) {
	for name, tc := range map[string]struct {
		sys          *fakeLogindSystem
		wantComplete bool
	}{
		"name belongs to another uid": {&fakeLogindSystem{sessions: []logindSession{gnomeWayland}, uidFor: map[string]int{"alice": 1001}}, true},
		"name lookup fails":           {&fakeLogindSystem{sessions: []logindSession{gnomeWayland}, uidErr: errors.New("nss timeout")}, false},
	} {
		t.Run(name, func(t *testing.T) {
			got, err := ResolveLogindSessionUsers(tc.sys, DefaultGraphicalLoginServices)
			if err != nil {
				t.Fatal(err)
			}
			if len(got.Usernames) != 0 {
				t.Fatalf("Usernames = %v; want alice refused", got.Usernames)
			}
			if got.Complete != tc.wantComplete {
				t.Fatalf("Complete = %v, want %v", got.Complete, tc.wantComplete)
			}
			if len(got.Refused) != 1 || got.Refused[0].UID != 1000 {
				t.Fatalf("Refused = %+v, want uid 1000", got.Refused)
			}
		})
	}
}

func TestResolveLogindSessionUsersBoundsTheSessionList(t *testing.T) {
	// Every listed session is read, however many there are on a shared host:
	// a graphical login listed after the first few dozen still joins, and
	// the answer is complete.
	t.Run("a long list is read to the end", func(t *testing.T) {
		sys := &fakeLogindSystem{}
		for i := range 200 {
			sys.sessions = append(sys.sessions, logindSession{id: fmt.Sprint(100 + i), uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd"})
		}
		sys.sessions = append(sys.sessions, gnomeWayland)
		got, err := ResolveLogindSessionUsers(sys, DefaultGraphicalLoginServices)
		if err != nil {
			t.Fatal(err)
		}
		if !got.Complete || !reflect.DeepEqual(got.Usernames, []string{"alice"}) {
			t.Fatalf("got %+v; want alice, complete", got)
		}
		if len(sys.showed) != 201 {
			t.Fatalf("queried %d sessions, want all 201", len(sys.showed))
		}
	})

	t.Run("a list past the ceiling is read up to it and is incomplete", func(t *testing.T) {
		sys := &fakeLogindSystem{}
		for i := range maxLogindSessions + 1 {
			sys.sessions = append(sys.sessions, logindSession{id: fmt.Sprint(100 + i), uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd"})
		}
		got, err := ResolveLogindSessionUsers(sys, DefaultGraphicalLoginServices)
		if err != nil {
			t.Fatal(err)
		}
		if got.Complete {
			t.Fatal("a list longer than the bound was read as a complete answer")
		}
		if len(sys.showed) > maxLogindSessions {
			t.Fatalf("queried %d sessions, bound is %d", len(sys.showed), maxLogindSessions)
		}
	})

	// The session queries of one answer share a time budget, so a logind
	// that answers slowly cannot hold the reconcile (and the helper starts
	// waiting on it) for one query timeout per session.
	t.Run("queries stop when the answer's time budget is spent", func(t *testing.T) {
		// Real time, scaled down: 40 sessions of 150 ms each, a few at a
		// time, against a 200 ms budget. Queries start in the first two
		// rounds only.
		restore := logindAnswerBudget
		logindAnswerBudget = 200 * time.Millisecond
		t.Cleanup(func() { logindAnswerBudget = restore })
		sys := &sleepyLogindSystem{fakeLogindSystem: &fakeLogindSystem{}, each: 150 * time.Millisecond}
		for i := range 40 {
			sys.sessions = append(sys.sessions, logindSession{id: fmt.Sprint(100 + i), uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd"})
		}
		got, err := ResolveLogindSessionUsers(sys, DefaultGraphicalLoginServices)
		if err != nil {
			t.Fatal(err)
		}
		if got.Complete {
			t.Fatal("an answer cut short by its time budget was read as complete")
		}
		if n := len(sys.showed); n < logindQueryWorkers || n > 3*logindQueryWorkers {
			t.Fatalf("queried %d sessions, want the queries to stop once the budget is spent (%d to %d)", n, logindQueryWorkers, 3*logindQueryWorkers)
		}
	})
}

// A logind that answers each query slowly must not starve the sessions listed
// last on every pass: the queries run a few at a time, so a list that fits
// the budget when queried together is answered in full and the answer is
// complete. Real time, scaled down: 20 sessions of 40 ms each would take
// 800 ms one after another, against a 600 ms budget.
func TestResolveLogindSessionUsersSlowQueriesDoNotStarveLaterSessions(t *testing.T) {
	restore := logindAnswerBudget
	logindAnswerBudget = 600 * time.Millisecond
	t.Cleanup(func() { logindAnswerBudget = restore })
	sys := &sleepyLogindSystem{fakeLogindSystem: &fakeLogindSystem{}, each: 40 * time.Millisecond}
	for i := range 19 {
		sys.sessions = append(sys.sessions, logindSession{id: fmt.Sprint(100 + i), uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd"})
	}
	sys.sessions = append(sys.sessions, gnomeWayland)
	got, err := ResolveLogindSessionUsers(sys, DefaultGraphicalLoginServices)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Complete || !reflect.DeepEqual(got.Usernames, []string{"alice"}) {
		t.Fatalf("got %+v; want alice (listed last), complete", got)
	}
}

// When the budget runs out before the list does, the next pass starts where
// this one stopped, so a session listed last is read within a few passes
// rather than never.
func TestResolveLogindSessionUsersLaterPassesReachTheEndOfTheList(t *testing.T) {
	restore := logindAnswerBudget
	logindAnswerBudget = 250 * time.Millisecond
	t.Cleanup(func() { logindAnswerBudget = restore })
	logindScanStart.Store(0)
	t.Cleanup(func() { logindScanStart.Store(0) })
	sys := &sleepyLogindSystem{fakeLogindSystem: &fakeLogindSystem{}, each: 100 * time.Millisecond}
	for i := range 10*logindQueryWorkers - 1 {
		sys.sessions = append(sys.sessions, logindSession{id: fmt.Sprint(100 + i), uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd"})
	}
	sys.sessions = append(sys.sessions, gnomeWayland)
	for pass := range 6 {
		got, err := ResolveLogindSessionUsers(sys, DefaultGraphicalLoginServices)
		if err != nil {
			t.Fatal(err)
		}
		if got.Complete {
			t.Fatalf("pass %d: an answer cut short by its budget was read as complete", pass)
		}
		if reflect.DeepEqual(got.Usernames, []string{"alice"}) {
			return
		}
	}
	t.Fatal("the session listed last was never read in six passes")
}

// sleepyLogindSystem sleeps for each on every session query.
type sleepyLogindSystem struct {
	*fakeLogindSystem
	each time.Duration
}

func (s *sleepyLogindSystem) ShowSession(id string) (string, error) {
	time.Sleep(s.each)
	return s.fakeLogindSystem.ShowSession(id)
}

// The reconcile reports an answer that was not complete, so the caller can
// ask again soon instead of waiting for the next session event.
func TestReconcileLinuxIPCGroupMembersReportsAnIncompleteAnswer(t *testing.T) {
	failed := gnomeWayland
	failed.showErr = errors.New("loginctl: exit status 1")
	for name, tc := range map[string]struct {
		sessions   []logindSession
		incomplete bool
	}{
		"complete":            {[]logindSession{gnomeWayland}, false},
		"a session not shown": {[]logindSession{kdeX11, failed}, true},
	} {
		t.Run(name, func(t *testing.T) {
			res, err := ReconcileLinuxIPCGroupMembers(&fakeLogindSystem{sessions: tc.sessions}, DefaultGraphicalLoginServices, newFakeGroup(), &fakeRecord{}, newTestConfirmation(newFakeClock()))
			if err != nil {
				t.Fatal(err)
			}
			if res.Incomplete != tc.incomplete {
				t.Fatalf("Incomplete = %v, want %v", res.Incomplete, tc.incomplete)
			}
		})
	}
}

// reconcileLinuxTwice runs the Linux reconcile twice,
// IPCGroupRemovalConfirmInterval apart, and returns both results.
func reconcileLinuxTwice(t *testing.T, sys LogindSessionSystem, g IPCGroupMembers, r AddedMemberRecord) (IPCGroupReconcileResult, IPCGroupReconcileResult) {
	t.Helper()
	return reconcileLinuxTwiceApart(t, sys, g, r, IPCGroupRemovalConfirmInterval)
}

// reconcileLinuxTwiceApart runs the Linux reconcile twice, d apart.
func reconcileLinuxTwiceApart(t *testing.T, sys LogindSessionSystem, g IPCGroupMembers, r AddedMemberRecord, d time.Duration) (IPCGroupReconcileResult, IPCGroupReconcileResult) {
	t.Helper()
	clock := newFakeClock()
	confirm := newTestConfirmation(clock)
	first, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, g, r, confirm)
	if err != nil {
		t.Fatal(err)
	}
	clock.advance(d)
	second, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, g, r, confirm)
	if err != nil {
		t.Fatal(err)
	}
	return first, second
}

func TestReconcileLinuxIPCGroupMembers(t *testing.T) {
	t.Run("a graphical session owner is added and recorded; an SSH login is not", func(t *testing.T) {
		g := newFakeGroup()
		r := &fakeRecord{}
		sys := &fakeLogindSystem{sessions: []logindSession{gnomeWayland, sshLogin, textConsole}}
		res, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, g, r, nil)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(res.Added, []string{"alice"}) || !reflect.DeepEqual(res.AddedUIDs, []int{1000}) {
			t.Fatalf("added = %q %v", res.Added, res.AddedUIDs)
		}
		if !reflect.DeepEqual(g.sorted(), []string{"alice"}) || !reflect.DeepEqual(r.names, []string{"alice"}) {
			t.Fatalf("group = %q, record = %q", g.sorted(), r.names)
		}
	})

	t.Run("a recorded account whose session ended stays while the account exists", func(t *testing.T) {
		g := newFakeGroup("alice", "bob")
		r := &fakeRecord{names: []string{"alice", "bob"}}
		sys := &fakeLogindSystem{sessions: []logindSession{gnomeWayland}}
		first, second := reconcileLinuxTwice(t, sys, g, r)
		if len(first.Removed)+len(second.Removed) != 0 || !reflect.DeepEqual(second.RemovalVetoed, []string{"bob"}) {
			t.Fatalf("removed %q / %q, kept %q", first.Removed, second.Removed, second.RemovalVetoed)
		}
		if !reflect.DeepEqual(g.sorted(), []string{"alice", "bob"}) || !reflect.DeepEqual(r.names, []string{"alice", "bob"}) {
			t.Fatalf("group = %q, record = %q", g.sorted(), r.names)
		}
	})

	t.Run("an account the agent did not record is never removed", func(t *testing.T) {
		g := newFakeGroup("gone", "sshuser", "admin1", "olduser")
		r := &fakeRecord{names: []string{"gone"}}
		// olduser and admin1 have no account any more either; only the
		// recorded one is removed.
		sys := &fakeLogindSystem{sessions: []logindSession{sshLogin}}
		_, second := reconcileLinuxTwiceApart(t, sys, g, r, IPCGroupAccountGoneConfirmInterval)
		if !reflect.DeepEqual(second.Removed, []string{"gone"}) {
			t.Fatalf("removed %q, want only the recorded gone", second.Removed)
		}
		if !reflect.DeepEqual(g.sorted(), []string{"admin1", "olduser", "sshuser"}) {
			t.Fatalf("group = %q", g.sorted())
		}
	})

	t.Run("an incomplete answer removes nobody", func(t *testing.T) {
		g := newFakeGroup("alice", "bob")
		r := &fakeRecord{names: []string{"alice", "bob"}}
		sys := &fakeLogindSystem{sessions: []logindSession{gnomeWayland, {id: "5", uid: "1001", showErr: errors.New("exit status 1")}}}
		first, second := reconcileLinuxTwice(t, sys, g, r)
		if len(first.Removed)+len(second.Removed) != 0 {
			t.Fatalf("removed %q / %q from an incomplete answer", first.Removed, second.Removed)
		}
	})

	t.Run("a malformed answer adds and removes nobody", func(t *testing.T) {
		g := newFakeGroup("bob")
		r := &fakeRecord{names: []string{"bob"}}
		sys := &fakeLogindSystem{sessions: []logindSession{
			gnomeWayland, {id: "7", uid: "1003", typ: "tty", class: "user", remote: "yes", state: "active", service: "sshd", extra: "Type=x11\n"},
		}}
		first, second := reconcileLinuxTwice(t, sys, g, r)
		if len(first.Added)+len(second.Added)+len(first.Removed)+len(second.Removed) != 0 {
			t.Fatalf("changed the group from a malformed answer: %+v %+v", first, second)
		}
	})

	t.Run("no login service changes nothing", func(t *testing.T) {
		g := newFakeGroup("bob")
		r := &fakeRecord{names: []string{"bob"}}
		sys := &fakeLogindSystem{listErr: fmt.Errorf("loginctl: %w", ErrNoLoginService)}
		res, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, g, r, newTestConfirmation(newFakeClock()))
		if !errors.Is(err, ErrNoLoginService) {
			t.Fatalf("err = %v, want ErrNoLoginService", err)
		}
		if len(res.Added)+len(res.Removed) != 0 || r.saves != 0 || !reflect.DeepEqual(g.sorted(), []string{"bob"}) {
			t.Fatalf("changed something without a login service: %+v", res)
		}
	})

	t.Run("a recorded account whose uid cannot be looked up is kept", func(t *testing.T) {
		g := newFakeGroup("bob")
		r := &fakeRecord{names: []string{"bob"}}
		sys := &fakeLogindSystem{uidErr: errors.New("nss timeout")}
		_, second := reconcileLinuxTwice(t, sys, g, r)
		if len(second.Removed) != 0 {
			t.Fatalf("removed %q while its account could not be looked up", second.Removed)
		}
	})
}

// Group edits on Linux.

type recordingRunner struct {
	calls [][]string
	group string // /etc/group content served after each call
	after func(args []string) string
	err   error
}

func (r *recordingRunner) run(args []string) (string, error) {
	r.calls = append(r.calls, append([]string(nil), args...))
	if r.after != nil {
		r.group = r.after(args)
	}
	return "", r.err
}

func TestParseEtcGroupMembers(t *testing.T) {
	const content = "root:x:0:\nbreezed:x:998:mallory\nbreeze:x:999:alice,bob, carol \nusers:x:100:alice\n"
	got, err := parseEtcGroupMembers(content, "breeze")
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"alice", "bob", "carol"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("members = %q, want %q", got, want)
	}
	if got, err := parseEtcGroupMembers("breeze:x:999:\n", "breeze"); err != nil || len(got) != 0 {
		t.Fatalf("empty group = %q, %v", got, err)
	}
	if _, err := parseEtcGroupMembers("root:x:0:\n", "breeze"); err == nil {
		t.Fatal("a missing group must be an error, not an empty membership")
	}
	if _, err := parseEtcGroupMembers("breeze:x:999:a\nbreeze:x:999:b\n", "breeze"); err == nil {
		t.Fatal("a group listed twice must be an error")
	}
}

func TestEtcGroupMembersAddAndRemove(t *testing.T) {
	t.Run("add runs gpasswd with the name as one argument and verifies it", func(t *testing.T) {
		name := "o'brien$(id)"
		rr := &recordingRunner{group: "breeze:x:999:alice\n"}
		rr.after = func(args []string) string { return "breeze:x:999:alice," + args[1] + "\n" }
		g := etcGroupMembers{group: "breeze", readGroupFile: func() (string, error) { return rr.group, nil }, gpasswd: rr.run}
		added, err := g.Add(name)
		if err != nil || !added.Added || added.PriorUnknown {
			t.Fatalf("Add = %v, %v", added, err)
		}
		if want := [][]string{{"-a", name, "breeze"}}; !reflect.DeepEqual(rr.calls, want) {
			t.Fatalf("calls = %q, want %q", rr.calls, want)
		}
	})

	t.Run("add of an existing member runs nothing", func(t *testing.T) {
		rr := &recordingRunner{group: "breeze:x:999:alice\n"}
		g := etcGroupMembers{group: "breeze", readGroupFile: func() (string, error) { return rr.group, nil }, gpasswd: rr.run}
		added, err := g.Add("alice")
		if err != nil || added.Added || len(rr.calls) != 0 {
			t.Fatalf("Add = %v, %v, calls %q", added, err, rr.calls)
		}
	})

	t.Run("add that does not show up in the group file is an error", func(t *testing.T) {
		rr := &recordingRunner{group: "breeze:x:999:\n"}
		g := etcGroupMembers{group: "breeze", readGroupFile: func() (string, error) { return rr.group, nil }, gpasswd: rr.run}
		if added, err := g.Add("alice"); err == nil || added.Added {
			t.Fatalf("Add = %v, %v; want an error", added, err)
		}
	})

	t.Run("remove runs gpasswd -d and verifies it", func(t *testing.T) {
		rr := &recordingRunner{group: "breeze:x:999:alice,bob\n"}
		rr.after = func([]string) string { return "breeze:x:999:alice\n" }
		g := etcGroupMembers{group: "breeze", readGroupFile: func() (string, error) { return rr.group, nil }, gpasswd: rr.run}
		if err := g.Remove("bob"); err != nil {
			t.Fatal(err)
		}
		if want := [][]string{{"-d", "bob", "breeze"}}; !reflect.DeepEqual(rr.calls, want) {
			t.Fatalf("calls = %q, want %q", rr.calls, want)
		}
	})

	t.Run("remove that leaves the member is an error", func(t *testing.T) {
		rr := &recordingRunner{group: "breeze:x:999:alice,bob\n"}
		g := etcGroupMembers{group: "breeze", readGroupFile: func() (string, error) { return rr.group, nil }, gpasswd: rr.run}
		if err := g.Remove("bob"); err == nil {
			t.Fatal("want an error")
		}
	})

	t.Run("names that could change the command or the group file are refused before anything runs", func(t *testing.T) {
		for _, name := range []string{"", "-a", "--help", "a,b", "a b", "a\nb", "a:b", "a/b", "a\tb", strings.Repeat("x", 256)} {
			rr := &recordingRunner{group: "breeze:x:999:\n"}
			g := etcGroupMembers{group: "breeze", readGroupFile: func() (string, error) { return rr.group, nil }, gpasswd: rr.run}
			if _, err := g.Add(name); err == nil {
				t.Errorf("Add(%q) succeeded", name)
			}
			if err := g.Remove(name); err == nil {
				t.Errorf("Remove(%q) succeeded", name)
			}
			if _, err := g.IsMember(name); err == nil {
				t.Errorf("IsMember(%q) succeeded", name)
			}
			if len(rr.calls) != 0 {
				t.Errorf("ran gpasswd for %q: %q", name, rr.calls)
			}
		}
	})
}

func TestLinuxIPCGroupAddedRecordPath(t *testing.T) {
	if LinuxIPCGroupAddedRecordPath != "/etc/breeze/breeze_group_added_members" {
		t.Fatalf("record path = %q", LinuxIPCGroupAddedRecordPath)
	}
}
