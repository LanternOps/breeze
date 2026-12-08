package sessionbroker

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// ownerKeyTestBroker returns a broker that decides owner keys as goos would,
// with the platform lookups replaced by the given sources.
func ownerKeyTestBroker(t *testing.T, goos string, src ownerKeySources) *Broker {
	t.Helper()
	b := New(filepath.Join(t.TempDir(), "s.sock"), nil)
	b.SetGOOSForTest(goos)
	b.ownerKeys.sourcesOverride = &src
	return b
}

func windowsOwnerSession(sid, winSession string, verified bool) *Session {
	s := NewSession(nil, 0, sid, "CONTOSO\\alice", "", "assist-"+winSession, []string{ipc.ScopeAssist})
	s.accountIdentity = sid
	s.WinSessionID = winSession
	s.WinSessionVerified = verified
	return s
}

const testSID = "S-1-5-21-1004336348-1177238915-682003330-1001"

func TestOwnerKey_Windows_RejectsUnverifiedSession(t *testing.T) {
	b := ownerKeyTestBroker(t, "windows", ownerKeySources{})
	b.SetConsoleSessionIDFunc(func() string { return "1" })
	if _, _, _, ok := b.OwnerKeyForSession(windowsOwnerSession(testSID, "1", false)); ok {
		t.Fatal("a session whose Windows session id was self-reported must not get an owner key")
	}
}

func TestOwnerKey_Windows_RejectsNonConsoleSession(t *testing.T) {
	b := ownerKeyTestBroker(t, "windows", ownerKeySources{})
	b.SetConsoleSessionIDFunc(func() string { return "1" })
	if _, _, _, ok := b.OwnerKeyForSession(windowsOwnerSession(testSID, "3", true)); ok {
		t.Fatal("a verified session outside the console session must not get an owner key")
	}
}

func TestOwnerKey_Windows_UsesSIDNotClientUsername(t *testing.T) {
	b := ownerKeyTestBroker(t, "windows", ownerKeySources{})
	b.SetConsoleSessionIDFunc(func() string { return "1" })
	s := windowsOwnerSession(testSID, "1", true)
	key, kind, display, ok := b.OwnerKeyForSession(s)
	if !ok {
		t.Fatal("verified console session should get an owner key")
	}
	if !OwnerKeyPattern.MatchString(key) {
		t.Fatal("expected the account key to match the shared owner-key pattern")
	}
	if key != "win:"+testSID || kind != OwnerKindWindowsSID {
		t.Fatalf("key/kind = %q/%q, want win:<SID>/windows_sid", key, kind)
	}
	if display != "CONTOSO\\alice" {
		t.Fatalf("display = %q, want the broker-resolved account name", display)
	}
}

func TestOwnerKey_Windows_RejectsServiceAccountsAndMalformedSIDs(t *testing.T) {
	b := ownerKeyTestBroker(t, "windows", ownerKeySources{})
	b.SetConsoleSessionIDFunc(func() string { return "1" })
	for _, sid := range []string{"S-1-5-18", "S-1-5-19", "S-1-5-20", "", "alice", "S-1-5-21-1;DROP", "s-1-5-21-1-2-3-1001"} {
		if _, _, _, ok := b.OwnerKeyForSession(windowsOwnerSession(sid, "1", true)); ok {
			t.Fatalf("SID %q must not get an owner key", sid)
		}
	}
}

const dsclFixture = "GeneratedUID: 5D0F7A62-3C1E-4C0B-9A6E-2B1F4E7D8C90\nUniqueID: 501\n"

func TestOwnerKey_Darwin_UsesGeneratedUID(t *testing.T) {
	var asked string
	b := ownerKeyTestBroker(t, "darwin", ownerKeySources{
		dsclReadGeneratedUID: func(name string) (string, error) { asked = name; return dsclFixture, nil },
	})
	s := NewSession(nil, 501, "501", "alice", "", "assist-1", []string{ipc.ScopeAssist})
	s.accountIdentity = "501"
	key, kind, display, ok := b.OwnerKeyForSession(s)
	if !ok {
		t.Fatal("expected an owner key")
	}
	if asked != "alice" {
		t.Fatalf("dscl asked for %q, want the account resolved from the kernel uid", asked)
	}
	if !OwnerKeyPattern.MatchString(key) {
		t.Fatal("expected the account key to match the shared owner-key pattern")
	}
	if key != "mac:5D0F7A62-3C1E-4C0B-9A6E-2B1F4E7D8C90" || kind != OwnerKindMacOSGUID || display != "alice" {
		t.Fatalf("got %q %q %q", key, kind, display)
	}
}

func TestOwnerKey_Darwin_RefusesRootUnresolvedOrMalformed(t *testing.T) {
	cases := []struct {
		name    string
		uid     uint32
		user    string
		dscl    string
		dsclErr error
	}{
		{"directory record changed uid", 502, "alice", dsclFixture, nil},
		{"root", 0, "root", dsclFixture, nil},
		{"unresolved account", 501, "", dsclFixture, nil},
		{"dscl failed", 501, "alice", "", errors.New("eDSRecordNotFound")},
		{"not a uuid", 501, "alice", "GeneratedUID: nope\n", nil},
		{"two values", 501, "alice", "GeneratedUID: 5D0F7A62-3C1E-4C0B-9A6E-2B1F4E7D8C90 5D0F7A62-3C1E-4C0B-9A6E-2B1F4E7D8C91\n", nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			b := ownerKeyTestBroker(t, "darwin", ownerKeySources{
				dsclReadGeneratedUID: func(string) (string, error) { return tc.dscl, tc.dsclErr },
			})
			s := NewSession(nil, tc.uid, "x", tc.user, "", "assist-1", []string{ipc.ScopeAssist})
			s.accountIdentity = "x"
			if _, _, _, ok := b.OwnerKeyForSession(s); ok {
				t.Fatal("expected no owner key")
			}
		})
	}
}

// fakeLinuxAccounts is a mutable passwd + home-inode table for the Linux tests.
type fakeLinuxAccounts map[uint32]linuxAccountFacts

func (f fakeLinuxAccounts) lookup(uid uint32) (linuxAccountFacts, error) {
	a, ok := f[uid]
	if !ok {
		return linuxAccountFacts{}, errors.New("no such uid")
	}
	return a, nil
}

func linuxOwnerSession(uid uint32) *Session {
	id := strconv.FormatUint(uint64(uid), 10)
	s := NewSession(nil, uid, id, "alice", "", "assist-1", []string{ipc.ScopeAssist})
	s.accountIdentity = id
	return s
}

func linuxBroker(t *testing.T, path string, accounts fakeLinuxAccounts) *Broker {
	b := ownerKeyTestBroker(t, "linux", ownerKeySources{linuxAccount: accounts.lookup})
	b.SetAssistAccountsPath(path)
	return b
}

func mustLinuxKey(t *testing.T, b *Broker, s *Session) string {
	t.Helper()
	key, kind, display, ok := b.OwnerKeyForSession(s)
	if !ok {
		t.Fatal("expected an owner key")
	}
	if !OwnerKeyPattern.MatchString(key) {
		t.Fatal("expected the account key to match the shared owner-key pattern")
	}
	if kind != OwnerKindLinuxUID || !strings.HasPrefix(key, "lin:1000:") || display != "alice" && display != "bob" {
		t.Fatalf("got %q %q %q", key, kind, display)
	}
	return key
}

func TestOwnerKey_Linux_SameEpochAcrossRestarts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "assist-accounts.json")
	accounts := fakeLinuxAccounts{1000: {Username: "alice", HomeInode: 42}}
	first := mustLinuxKey(t, linuxBroker(t, path, accounts), linuxOwnerSession(1000))
	again := mustLinuxKey(t, linuxBroker(t, path, accounts), linuxOwnerSession(1000))
	if first != again {
		t.Fatalf("key changed across a restart: %q then %q", first, again)
	}
	if runtime.GOOS != "windows" {
		fi, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm() != 0o600 {
			t.Fatalf("assist-accounts.json mode = %v, want 0600", fi.Mode().Perm())
		}
	}
}

func TestOwnerKey_Linux_NewEpochWhenUsernameChangesForSameUID(t *testing.T) {
	path := filepath.Join(t.TempDir(), "assist-accounts.json")
	accounts := fakeLinuxAccounts{1000: {Username: "alice", HomeInode: 42}}
	b := linuxBroker(t, path, accounts)
	before := mustLinuxKey(t, b, linuxOwnerSession(1000))
	accounts[1000] = linuxAccountFacts{Username: "bob", HomeInode: 42}
	after := mustLinuxKey(t, b, linuxOwnerSession(1000))
	if before == after {
		t.Fatal("a different account name on the same uid must get a new epoch")
	}
	// And a restart keeps the new one.
	if again := mustLinuxKey(t, linuxBroker(t, path, accounts), linuxOwnerSession(1000)); again != after {
		t.Fatalf("new epoch not persisted: %q then %q", after, again)
	}
}

func TestOwnerKey_Linux_NewEpochWhenHomeInodeChanges(t *testing.T) {
	path := filepath.Join(t.TempDir(), "assist-accounts.json")
	accounts := fakeLinuxAccounts{1000: {Username: "alice", HomeInode: 42}}
	b := linuxBroker(t, path, accounts)
	before := mustLinuxKey(t, b, linuxOwnerSession(1000))
	accounts[1000] = linuxAccountFacts{Username: "alice", HomeInode: 43}
	if after := mustLinuxKey(t, b, linuxOwnerSession(1000)); before == after {
		t.Fatal("a recreated home directory must get a new epoch")
	}
}

func TestOwnerKey_Linux_LostOrCorruptFileGivesNewEpoch(t *testing.T) {
	path := filepath.Join(t.TempDir(), "assist-accounts.json")
	accounts := fakeLinuxAccounts{1000: {Username: "alice", HomeInode: 42}}
	before := mustLinuxKey(t, linuxBroker(t, path, accounts), linuxOwnerSession(1000))
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if after := mustLinuxKey(t, linuxBroker(t, path, accounts), linuxOwnerSession(1000)); after == before {
		t.Fatal("a corrupt store must give a new epoch, never the old one")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if after := mustLinuxKey(t, linuxBroker(t, path, accounts), linuxOwnerSession(1000)); after == before {
		t.Fatal("a lost store must give a new epoch")
	}
}

func TestOwnerKey_Linux_RefusesRootUnknownAccountAndNoStore(t *testing.T) {
	accounts := fakeLinuxAccounts{0: {Username: "root", HomeInode: 2}, 1000: {Username: "alice", HomeInode: 42}}
	path := filepath.Join(t.TempDir(), "assist-accounts.json")
	if _, _, _, ok := linuxBroker(t, path, accounts).OwnerKeyForSession(linuxOwnerSession(0)); ok {
		t.Fatal("root must not get an owner key")
	}
	if _, _, _, ok := linuxBroker(t, path, accounts).OwnerKeyForSession(linuxOwnerSession(2000)); ok {
		t.Fatal("an account the directory does not know must not get an owner key")
	}
	if _, _, _, ok := linuxBroker(t, "", accounts).OwnerKeyForSession(linuxOwnerSession(1000)); ok {
		t.Fatal("without a place to keep the epoch there is no owner key")
	}
	unwritable := filepath.Join(t.TempDir(), "missing-dir", "assist-accounts.json")
	if _, _, _, ok := linuxBroker(t, unwritable, accounts).OwnerKeyForSession(linuxOwnerSession(1000)); ok {
		t.Fatal("an epoch that cannot be stored must not be handed out")
	}
}

func TestOwnerKey_UnknownOSAndNilSession(t *testing.T) {
	b := ownerKeyTestBroker(t, "freebsd", ownerKeySources{})
	if _, _, _, ok := b.OwnerKeyForSession(linuxOwnerSession(1000)); ok {
		t.Fatal("unsupported OS must not get an owner key")
	}
	if _, _, _, ok := b.OwnerKeyForSession(nil); ok {
		t.Fatal("nil session must not get an owner key")
	}
}

func TestParsePasswdHome(t *testing.T) {
	name, home, err := parsePasswdHome("alice:x:1000:1000:Alice,,,:/home/alice:/bin/bash\n", "1000")
	if err != nil || name != "alice" || home != "/home/alice" {
		t.Fatalf("got %q %q %v", name, home, err)
	}
	if _, _, err := parsePasswdHome("alice:x::1000::/home/alice:/bin/sh", "1000"); err == nil {
		t.Fatal("refuse a directory record without the kernel uid")
	}
	if _, _, err := parsePasswdHome("alice:x:1001:1000::/home/alice:/bin/sh", "1000"); err == nil {
		t.Fatal("refuse a directory record for another uid")
	}
	if _, _, err := parsePasswdHome("alice:x:1000", "1000"); err == nil {
		t.Fatal("malformed entry must fail")
	}
	if _, _, err := parsePasswdHome("alice:x:1000:1000::relative:/bin/sh", "1000"); err == nil {
		t.Fatal("a relative home directory must fail")
	}
}

func TestPrincipalTokenProtocolFromAuth_AssistOnly(t *testing.T) {
	if v := principalTokenProtocolFromAuth(ipc.HelperRoleAssist, ipc.AuthRequest{PrincipalTokenProtocolVersion: 1}); v != 1 {
		t.Fatalf("assist advertising 1 = %d", v)
	}
	if v := principalTokenProtocolFromAuth(ipc.HelperRoleAssist, ipc.AuthRequest{PrincipalTokenProtocolVersion: 7}); v != 1 {
		t.Fatalf("a newer assist clamps to what this agent speaks, got %d", v)
	}
	if v := principalTokenProtocolFromAuth(ipc.HelperRoleAssist, ipc.AuthRequest{}); v != 0 {
		t.Fatalf("assist advertising nothing = %d", v)
	}
	if v := principalTokenProtocolFromAuth(ipc.HelperRoleUser, ipc.AuthRequest{PrincipalTokenProtocolVersion: 1}); v != 0 {
		t.Fatalf("a non-assist helper must never claim it, got %d", v)
	}
}

func TestOwnerKey_Linux_ForgetLostFileWithoutRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "assist-accounts.json")
	b := linuxBroker(t, path, fakeLinuxAccounts{1000: {Username: "alice", HomeInode: 42}})
	s := linuxOwnerSession(1000)
	before := mustLinuxKey(t, b, s)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if mustLinuxKey(t, b, s) == before {
		t.Fatal("lost epoch file must give a new epoch immediately")
	}
}

func TestOwnerKey_Linux_OnlyReuseAPrivateEpochFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix file modes")
	}
	path := filepath.Join(t.TempDir(), "assist-accounts.json")
	b := linuxBroker(t, path, fakeLinuxAccounts{1000: {Username: "alice", HomeInode: 42}})
	s := linuxOwnerSession(1000)
	before := mustLinuxKey(t, b, s)
	if err := os.Chmod(path, 0o666); err != nil {
		t.Fatal(err)
	}
	if after := mustLinuxKey(t, b, s); after == before {
		t.Fatal("reused writable account history")
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatal("epoch file must be private")
	}
}

func TestPrincipalTokenAdvertisementOnAdmittedSession(t *testing.T) {
	for _, role := range []ipc.HelperRole{ipc.HelperRoleAssist, ipc.HelperRoleUser} {
		s := NewSession(nil, 501, "501", "alice", "", "s", nil)
		var auth ipc.AuthRequest
		if err := json.Unmarshal([]byte(`{"principalTokenProtocolVersion":2,"username":"reported"}`), &auth); err != nil {
			t.Fatal(err)
		}
		applyAuthAdvertisements(s, role, auth)
		if (s.PrincipalTokenProtocolVersion == 1) != (role == ipc.HelperRoleAssist) {
			t.Fatal("unexpected protocol on admitted session")
		}
		if shouldForwardUnsolicitedHelperMessage(s, &ipc.Envelope{Type: ipc.TypeHelperPrincipalToken}) {
			t.Fatal("principal token frame is outbound only")
		}
	}
}

func TestOwnerKeyLinuxBirthTimeContinuity(t *testing.T) {
	first := time.Unix(123, 0).UTC()
	later := first.Add(time.Nanosecond)
	for _, tc := range []struct {
		name      string
		old, next *time.Time
		same      bool
	}{
		{"unavailable", nil, nil, true},
		{"unchanged", &first, &first, true},
		{"reused inode", &first, &later, false},
		{"newly available", nil, &first, false},
		{"newly unavailable", &first, nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "assist-accounts.json")
			key := func(birth *time.Time) string {
				a := linuxAccountFacts{Username: "alice", HomeInode: 42, HomeBirthTime: birth}
				return mustLinuxKey(t, linuxBroker(t, path, fakeLinuxAccounts{1000: a}), linuxOwnerSession(1000))
			}
			if (key(tc.old) == key(tc.next)) != tc.same {
				t.Fatal("unexpected continuity for reused inode")
			}
		})
	}
}

func TestOwnerKeyWindowsSIDSubAuthorityCount(t *testing.T) {
	b := ownerKeyTestBroker(t, "windows", ownerKeySources{})
	b.SetConsoleSessionIDFunc(func() string { return "1" })
	for _, n := range []int{0, 1, 15, 16} {
		sid := "S-1-5" + strings.Repeat("-42", n)
		_, _, _, ok := b.OwnerKeyForSession(windowsOwnerSession(sid, "1", true))
		if ok != (n >= 1 && n <= 15) {
			t.Errorf("%d sub-authorities: admitted=%v", n, ok)
		}
	}
}
