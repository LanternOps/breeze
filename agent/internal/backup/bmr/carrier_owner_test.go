package bmr

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// ownedEntry is a manifest entry with a recorded owner: 0 for the system, -1
// for none.
type ownedEntry struct {
	path, content, link string
	uid                 int
	mode                os.FileMode // of a folder
}

func recoverOwned(t *testing.T, attested bool, entries ...ownedEntry) *RecoveryResult {
	t.Helper()
	res, err := recoverOwnedFrom(t, attested, func(p providers.BackupProvider) providers.BackupProvider { return p }, entries...)
	if err != nil {
		t.Fatalf("recovery: %v (%+v)", err, res)
	}
	return res
}

// recoverOwnedFrom is recoverOwned with a provider around the store.
func recoverOwnedFrom(t *testing.T, attested bool, around func(providers.BackupProvider) providers.BackupProvider, entries ...ownedEntry) (*RecoveryResult, error) {
	t.Helper()
	const id = "snap-owned"
	fx := &recoveryFixture{baseDir: t.TempDir(), snapshotID: id}
	fx.provider = privateTestLocalProvider(t, fx.baseDir)
	snap := backup.Snapshot{ID: id}
	for i, e := range entries {
		f := backup.SnapshotFile{SourcePath: e.path, LinkTarget: e.link}
		if e.uid >= 0 {
			f.Owner = &backup.FileOwner{UID: e.uid, GID: e.uid}
		}
		switch {
		case e.link != "":
			f.Kind = backup.KindSymlink
		case e.content == "":
			f.Kind, f.ModeBits = backup.KindDir, uint32(os.ModeDir|e.mode|0o700)
		default:
			f.BackupPath = path.Join("snapshots", id, "files", fmt.Sprintf("f%d", i))
			f.Size, f.Checksum, f.Mode = int64(len(e.content)), integrity.DigestBytes([]byte(e.content)), 0o644
			fx.putObject(t, f.BackupPath, []byte(e.content))
		}
		snap.Files = append(snap.Files, f)
	}
	data, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	fx.putObject(t, path.Join("snapshots", id, "manifest.json"), data)
	cfg := RecoveryConfig{SnapshotID: id}
	if attested {
		cfg.Integrity = attestedExpectation(t, id, data)
	}
	orig := newRestorerFunc
	newRestorerFunc = func() Restorer { return &fakeStateRestorer{} }
	t.Cleanup(func() { newRestorerFunc = orig })
	return RunRecoveryContext(t.Context(), cfg, around(fx.provider))
}

// machineOwners makes folders belong to others for the test: by path, also
// for what lies below. What the recovery creates belongs to the system.
type machineOwners struct {
	users  map[string]string   // path -> owner
	others map[string][]string // path -> who else can create something there
}

func ownersOnMachine(t *testing.T) *machineOwners {
	t.Helper()
	m := &machineOwners{users: map[string]string{}, others: map[string][]string{}}
	orig := pathOwner
	pathOwner = func(name string) (string, []string, error) {
		info, err := os.Stat(name)
		if err != nil {
			return "", nil, err
		}
		for p, owner := range m.users {
			if known, err := os.Stat(p); err == nil && os.SameFile(info, known) {
				return owner, m.others[p], nil
			}
		}
		return systemOwner, nil, nil
	}
	t.Cleanup(func() { pathOwner = orig })
	return m
}

func (m *machineOwners) folder(t *testing.T, name, owner string, others ...string) {
	t.Helper()
	if err := os.MkdirAll(name, 0o755); err != nil {
		t.Fatal(err)
	}
	m.users[name], m.others[name] = owner, others
}

const testUser = 4711 // No account of the machine that runs the tests.

func inBothOrders(t *testing.T, test func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry)) {
	for _, attested := range []bool{false, true} {
		for _, reversed := range []bool{false, true} {
			t.Run(fmt.Sprintf("attested=%v reversed=%v", attested, reversed), func(t *testing.T) {
				test(t, attested, func(e []ownedEntry) []ownedEntry {
					e = slices.Clone(e)
					if reversed {
						slices.Reverse(e)
					}
					return e
				})
			})
		}
	}
}

// Which recorded links carry the content below them.
func TestRecoveryLinks_WhichLinksCarry(t *testing.T) {
	user := fmt.Sprint(testUser)
	for _, c := range []struct {
		name         string
		link, folder int    // recorded owners; folder -1: no entry
		home, place  string // owners on the machine; "-": missing
		others       []string
		walked       bool // the backup went through the folder above home
		standing     bool
		carries      bool
	}{
		{name: "the system's link", folder: -1, home: systemOwner, place: systemOwner, carries: true},
		{name: "the system's link, nothing there", folder: -1, walked: true, home: "-", place: "-", carries: true},
		{name: "the system's link in the selected folder, nothing there", folder: -1, home: "-", place: "-"},
		{name: "the system's link in its recorded folder, nothing there", folder: 0, home: "-", place: "-", carries: true},
		{name: "the system's link to a service's folder", folder: -1, home: systemOwner, place: "33", carries: true},
		{name: "a user's link to his folder", link: testUser, folder: testUser, home: user, place: user, carries: true},
		{name: "a user's link in the system's folder to his folder", link: testUser, folder: -1, home: systemOwner, place: user, carries: true},
		{name: "a user's link to his folder, home missing", link: testUser, folder: testUser, home: "-", place: user, carries: true},
		{name: "a user's link to the system's folder", link: testUser, folder: testUser, home: user, place: systemOwner},
		{name: "a user's link to another user's folder", link: testUser, folder: testUser, home: user, place: "33"},
		{name: "a user's link, its place missing", link: testUser, folder: testUser, home: user, place: "-"},
		{name: "a user's link, nothing there", link: testUser, folder: testUser, home: "-", place: "-"},
		{name: "a user's link, home missing", link: testUser, folder: testUser, home: "-", place: systemOwner},
		{name: "the system's link in a user's folder", folder: testUser, home: "-", place: systemOwner},
		{name: "the system's link in a folder that is a user's now", folder: -1, home: user, place: systemOwner},
		{name: "a user's link that stands", link: testUser, folder: testUser, home: user, place: systemOwner, standing: true, carries: true},
		{name: "no owner recorded, the system's folder", link: -1, folder: -1, home: systemOwner, place: systemOwner, carries: true},
		{name: "no owner recorded, folder missing", link: -1, folder: -1, home: "-", place: systemOwner},
		{name: "no owner recorded, a user's folder", link: -1, folder: -1, home: user, place: systemOwner},
		{name: "no owner recorded, owners that nobody can tell", link: -1, folder: -1, home: unknownOwner, place: unknownOwner},
		{name: "no owner recorded, a user's folder and place", link: -1, folder: -1, home: user, place: user, carries: true},
		{name: "no owner recorded, the system's folder where a user can create", link: -1, folder: -1, home: systemOwner, others: []string{user}, place: systemOwner},
		{name: "no owner recorded, the system's folder where a user can create, his place", link: -1, folder: -1, home: systemOwner, others: []string{user}, place: user, carries: true},
		{name: "no owner recorded, a folder where many can create", link: -1, folder: -1, home: systemOwner, others: []string{user, "33"}, place: user},
	} {
		t.Run(c.name, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				m := ownersOnMachine(t)
				home, place := filepath.Join(root, "home"), filepath.Join(root, "place")
				link := filepath.Join(home, "a")
				if c.home != "-" {
					m.folder(t, home, c.home, c.others...)
				}
				if c.place != "-" {
					m.folder(t, place, c.place)
				}
				if c.standing {
					folderLinkOrSkip(t, place, link)
				}
				entries := []ownedEntry{
					{path: link, link: place, uid: c.link},
					{path: filepath.Join(link, "x"), content: "x", uid: -1},
					{path: filepath.Join(link, "deep", "y"), content: "y", uid: -1},
				}
				if c.folder >= 0 {
					entries = append(entries, ownedEntry{path: home, uid: c.folder, mode: 0o755})
				}
				if c.walked {
					entries = append(entries, ownedEntry{path: filepath.Join(root, "private"), mode: 0o700})
				}
				for run := 1; run <= 2; run++ {
					res := recoverOwned(t, attested, order(entries)...)
					if res.Status != "completed" || res.FailedFiles != 0 {
						t.Fatalf("run %d: %+v", run, res)
					}
					wantFile(t, filepath.Join(link, "x"), "x")
					wantFile(t, filepath.Join(link, "deep", "y"), "y")
					_, err := os.Lstat(filepath.Join(place, "x"))
					if c.carries {
						wantLinkTo(t, link, place)
						if err != nil || linkNotes(res) != "" {
							t.Fatalf("run %d: %v, notes %q", run, err, linkNotes(res))
						}
						continue
					}
					if info, lerr := os.Lstat(link); err == nil || lerr != nil || !info.IsDir() || !strings.Contains(linkNotes(res), link) {
						t.Fatalf("run %d: at the place %v, link %v %v, notes %q", run, err, info, lerr, linkNotes(res))
					}
				}
			})
		})
	}
}

// The row of one link whose folder or path holds something else already.
func TestRecoveryLinks_AUsersLinkGivesWayWhateverStandsThere(t *testing.T) {
	for name, prepare := range machineStates {
		if strings.HasPrefix(name, "the same link") {
			continue
		}
		t.Run(name, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root, elsewhere := t.TempDir(), t.TempDir()
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				m := ownersOnMachine(t)
				home, place := filepath.Join(root, "home"), filepath.Join(root, "place")
				m.folder(t, home, fmt.Sprint(testUser))
				m.folder(t, place, systemOwner)
				link := filepath.Join(home, "a")
				prepare(t, link, place, elsewhere)
				res := recoverOwned(t, attested, order([]ownedEntry{
					{path: link, link: place, uid: testUser},
					{path: filepath.Join(link, "x"), content: "x", uid: -1},
				})...)
				wantNothingIn(t, place, elsewhere)
				if res.Status != "completed" || res.FailedFiles != 0 || !strings.Contains(linkNotes(res), link) {
					t.Fatalf("%+v", res)
				}
				wantFile(t, filepath.Join(link, "x"), "x")
			})
		})
	}
}

func wantNothingIn(t *testing.T, folders ...string) {
	t.Helper()
	for _, folder := range folders {
		if left, err := os.ReadDir(folder); err != nil || len(left) != 0 {
			t.Fatalf("something was written to %s: %v %v", folder, left, err)
		}
	}
}

// Links that lead through other links, or stand below them.
func TestRecoveryLinks_WhichChainsCarry(t *testing.T) {
	user := fmt.Sprint(testUser)
	for _, c := range []struct {
		name    string
		make    func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry
		content string // at this path
		carried string // and at this one, or nothing at all in "system"
	}{
		{"a link below a link that gives way", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("home/a"), link: at("gone"), uid: testUser},
				{path: at("home/a/sub"), uid: 0, mode: 0o750},
				{path: at("home/a/sub/b"), link: at("system"), uid: 0},
				{path: at("home/a/sub/b/x"), content: "x", uid: -1},
			}
		}, "home/a/sub/b/x", ""},
		{"a user's link through his other link", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("home/a"), link: "b", uid: testUser},
				{path: at("home/b"), link: at("system"), uid: testUser},
				{path: at("home/a/x"), content: "x", uid: -1},
			}
		}, "home/a/x", ""},
		{"the system's link through a user's link", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("srv/w"), link: at("home/b"), uid: 0},
				{path: at("home/b"), link: at("system"), uid: testUser},
				{path: at("srv/w/x"), content: "x", uid: -1},
			}
		}, "srv/w/x", ""},
		{"a link of the machine is replaced by the recorded one", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			m.folder(t, at("his/c"), user)
			folderLinkOrSkip(t, at("his"), at("home/b"))
			if err := os.Mkdir(at("system/c"), 0o755); err != nil {
				t.Fatal(err)
			}
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("home/a"), link: at("home/b/c"), uid: testUser},
				{path: at("home/b"), link: at("system"), uid: testUser},
				{path: at("home/a/x"), content: "x", uid: -1},
			}
		}, "home/a/x", ""},
		{"a user's link that is recorded under another name too", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("home/a"), link: at("system"), uid: testUser},
				{path: at("alias"), link: at("home"), uid: 0},
				{path: at("alias/a"), link: at("system"), uid: testUser},
				{path: at("alias/other"), content: "other", uid: -1},
				{path: at("home/a/x"), content: "x", uid: -1},
			}
		}, "home/a/x", ""},
		{"a user's link with content under another name", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("data/home/u"), uid: testUser, mode: 0o755},
				{path: at("data/home/u/a"), link: at("system"), uid: testUser},
				{path: at("data/home/u/b"), link: at("system"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, "home/u/a/x", ""},
		{"a user's link below a link that carries, with content under the other name", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("home/u"), uid: testUser, mode: 0o755},
				{path: at("home/u/a"), link: at("system"), uid: testUser},
				{path: at("data/home/u/a/x"), content: "x", uid: -1},
			}
		}, "data/home/u/a/x", ""},
		{"a link below one that gives way, with content under another name", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("alias"), link: at("home"), uid: 0},
				{path: at("home/a"), link: at("gone"), uid: testUser},
				{path: at("home/a/other"), content: "other", uid: -1},
				{path: at("home/a/b"), link: at("system"), uid: 0},
				{path: at("alias/a/b/x"), content: "x", uid: -1},
			}
		}, "home/a/b/x", ""},
		{"another link stands where a user's link belongs", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			folderLinkOrSkip(t, at("system"), at("data/home/u/a"))
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("data/home/u"), uid: testUser, mode: 0o755},
				{path: at("data/home/u/a"), link: at("data"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, "home/u/a/x", ""},
		{"a user's link below a link that only the machine has", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			folderLinkOrSkip(t, at("data/home"), at("home"))
			return []ownedEntry{
				{path: at("data/home/u"), uid: testUser, mode: 0o755},
				{path: at("data/home/u/a"), link: at("system"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, "home/u/a/x", ""},
		{"a user's link to his folder with content under another name", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			m.folder(t, at("disk/u"), user)
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("data/home/u"), uid: testUser, mode: 0o755},
				{path: at("data/home/u/a"), link: at("disk/u"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, "home/u/a/x", "disk/u/x"},
		{"a link that stands below a link that gives way", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			m.folder(t, at("home/a"), user)
			folderLinkOrSkip(t, at("system"), at("home/a/b"))
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("home/a"), link: at("gone"), uid: testUser},
				{path: at("home/a/b"), link: at("system"), uid: 0},
				{path: at("home/a/b/x"), content: "x", uid: -1},
			}
		}, "home/a/b/x", "system/x"},
		{"a user's release folders", func(t *testing.T, m *machineOwners, at func(string) string) []ownedEntry {
			for _, name := range []string{"app", "app/releases", "app/releases/2", "app/shared", "app/shared/storage"} {
				m.folder(t, at(name), user)
			}
			return []ownedEntry{
				{path: at("app"), uid: testUser, mode: 0o755},
				{path: at("app/releases/2"), uid: testUser, mode: 0o755},
				{path: at("app/current"), link: "releases/2", uid: testUser},
				{path: at("app/releases/2/storage"), link: "../../shared/storage", uid: testUser},
				{path: at("app/current/storage"), link: "../../shared/storage", uid: testUser},
				{path: at("app/current/storage/x"), content: "x", uid: -1},
			}
		}, "app/current/storage/x", "app/shared/storage/x"},
		{"the system's links, one through the other", func(t *testing.T, _ *machineOwners, at func(string) string) []ownedEntry {
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("data"), link: at("disk"), uid: 0},
				{path: at("home/u/x"), content: "x", uid: -1},
			}
		}, "home/u/x", "disk/home/u/x"},
	} {
		t.Run(c.name, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				m := ownersOnMachine(t)
				m.folder(t, at("system"), systemOwner)
				entries := order(c.make(t, m, at))
				first := recoverOwned(t, attested, entries...)
				res := recoverOwned(t, attested, entries...) // A second run ends like the first.
				for _, res := range []*RecoveryResult{first, res} {
					if res.Status != "completed" || res.FailedFiles != 0 {
						t.Fatalf("%+v", res)
					}
				}
				wantFile(t, at(c.content), "x")
				if c.name == "a user's link with content under another name" {
					wantLinkTo(t, at("data/home/u/b"), at("system")) // Nothing lies there.
					if notes := linkNotes(res); !strings.Contains(notes, at("data/home/u/a")) || strings.Contains(notes, at("data/home/u/b")) {
						t.Fatalf("notes %q", notes)
					}
				}
				if c.carried != "" {
					wantFile(t, at(c.carried), "x")
					return
				}
				for _, name := range []string{"system/x", "system/c/x"} {
					if _, err := os.Lstat(at(name)); err == nil {
						t.Fatalf("content at %s", name)
					}
				}
			})
		})
	}
}

// An empty folder where a link comes late makes room for a file that is
// recorded under another name of that place.
func TestRecoveryLinks_AFileWhereALinkComesLate(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		home := filepath.Join(root, "data", "u")
		m.folder(t, home, fmt.Sprint(testUser))
		m.folder(t, filepath.Join(root, "system"), systemOwner)
		if err := os.Mkdir(filepath.Join(home, "a"), 0o755); err != nil {
			t.Fatal(err)
		}
		res := recoverOwned(t, attested, order([]ownedEntry{
			{path: filepath.Join(root, "home"), link: filepath.Join(root, "data"), uid: 0},
			{path: home, uid: testUser, mode: 0o755},
			{path: filepath.Join(home, "a"), link: filepath.Join(root, "system", "x"), uid: testUser},
			{path: filepath.Join(root, "home", "u", "a"), content: "a", uid: -1},
		})...)
		if res.Status != "completed" || res.FailedFiles != 0 {
			t.Fatalf("%+v", res)
		}
		wantFile(t, filepath.Join(home, "a"), "a")
		wantNothingIn(t, filepath.Join(root, "system"))
	})
}

// lateLinkMachine is a machine and a backup where the link home/u/a comes
// late, and content belongs there under the name alias/u/a.
func lateLinkMachine(t *testing.T) (link, system string, entries []ownedEntry) {
	t.Helper()
	root := t.TempDir()
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	m := ownersOnMachine(t)
	user := filepath.Join(root, "home", "u")
	link, system = filepath.Join(user, "a"), filepath.Join(root, "system")
	m.folder(t, user, fmt.Sprint(testUser))
	m.folder(t, system, systemOwner)
	return link, system, []ownedEntry{
		{path: filepath.Join(root, "alias"), link: filepath.Join(root, "home"), uid: 0},
		{path: user, uid: testUser, mode: 0o755},
		{path: link, link: system, uid: testUser},
		{path: filepath.Join(root, "alias", "u", "a", "x"), content: "x", uid: -1},
	}
}

// If the content fails, the link still gives way: the next recovery must not
// find it there.
func TestRecoveryLinks_ALateLinkGivesWayToContentThatFails(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		link, system, entries := lateLinkMachine(t)
		fails := func(p providers.BackupProvider) providers.BackupProvider {
			return watchedProvider{p, func(local string) error {
				if strings.Contains(local, "alias") || strings.Contains(local, filepath.Dir(link)) {
					return errors.New("no answer")
				}
				return nil
			}}
		}
		res, _ := recoverOwnedFrom(t, attested, fails, order(entries)...)
		if res.Status != "partial" || res.FailedFiles != 1 || !strings.Contains(linkNotes(res), link) {
			t.Fatalf("%+v", res)
		}
		if res := recoverOwned(t, attested, order(entries)...); res.Status != "completed" {
			t.Fatalf("%+v", res)
		}
		wantFile(t, filepath.Join(link, "x"), "x")
		wantNothingIn(t, system)
	})
}

// An empty folder where a link comes late takes the content as it is.
func TestRecoveryLinks_ALateLinkMeetsAnEmptyFolder(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		link, system, entries := lateLinkMachine(t)
		if err := os.Mkdir(link, 0o711); err != nil {
			t.Fatal(err)
		}
		before, err := os.Lstat(link)
		if err != nil {
			t.Fatal(err)
		}
		if res := recoverOwned(t, attested, order(entries)...); res.Status != "completed" || !strings.Contains(linkNotes(res), link) {
			t.Fatalf("%+v", res)
		}
		after, err := os.Lstat(link)
		if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() {
			t.Fatalf("%v %v, before %v", after, err, before)
		}
		wantFile(t, filepath.Join(link, "x"), "x")
		wantNothingIn(t, system)
	})
}

// A recovery that stops early leaves what stood at the place of a late link.
func TestRecoveryLinks_AStoppedRecoveryPutsBackWhatStoodThere(t *testing.T) {
	for _, stood := range []string{"another link", "an empty folder"} {
		t.Run(stood, func(t *testing.T) {
			link, system, entries := lateLinkMachine(t)
			elsewhere := t.TempDir()
			if stood == "another link" {
				folderLinkOrSkip(t, elsewhere, link)
			} else if err := os.Mkdir(link, 0o711); err != nil {
				t.Fatal(err)
			}
			before, err := os.Lstat(link)
			if err != nil {
				t.Fatal(err)
			}
			for i := range 2 * maxConsecutiveDownloadFailures {
				entries = append([]ownedEntry{{path: filepath.Join(filepath.Dir(system), fmt.Sprintf("f%d", i)), content: "f", uid: -1}}, entries...)
			}
			fails := func(p providers.BackupProvider) providers.BackupProvider {
				return watchedProvider{p, func(local string) error {
					if strings.HasPrefix(local, filepath.Dir(system)) {
						return errors.New("no answer")
					}
					return nil
				}}
			}
			res, _ := recoverOwnedFrom(t, false, fails, entries...)
			if res.FilesRestored != 0 || res.FailedFiles != maxConsecutiveDownloadFailures {
				t.Fatalf("%+v", res)
			}
			after, err := os.Lstat(link)
			if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() {
				t.Fatalf("%v %v, before %v", after, err, before)
			}
			if left, err := os.ReadDir(filepath.Dir(link)); err != nil || len(left) != 1 {
				t.Fatalf("left behind: %v %v", left, err)
			}
			wantNothingIn(t, system, elsewhere)
		})
	}
}

// A late link below another one: the upper gives way, so that nothing is
// replaced behind it.
func TestRecoveryLinks_ALateLinkBelowALateLink(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		link, system, entries := lateLinkMachine(t)
		if err := os.WriteFile(filepath.Join(system, "x"), []byte("own"), 0o600); err != nil {
			t.Fatal(err)
		}
		entries[3].content, entries[3].link, entries[3].uid = "", filepath.Join(filepath.Dir(link), "his"), testUser
		for range 2 {
			res := recoverOwned(t, attested, order(entries)...)
			if res.Status != "completed" || !strings.Contains(linkNotes(res), link) {
				t.Fatalf("%+v", res)
			}
			wantFile(t, filepath.Join(system, "x"), "own")
			wantLinkTo(t, filepath.Join(link, "x"), entries[3].link)
		}
	})
}

// Nothing is set aside behind a link that has not been judged.
func TestRecoveryLinks_NothingIsSetAsideBehindALinkThatGivesWay(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		m.folder(t, at("home"), fmt.Sprint(testUser))
		m.folder(t, at("system"), systemOwner)
		symlinkOrSkip(t, "usr", at("system/lib"))
		watched := false
		watch := func(p providers.BackupProvider) providers.BackupProvider {
			return watchedProvider{p, func(local string) error {
				if strings.HasPrefix(local, root) {
					watched = true
					wantLinkTo(t, at("system/lib"), "usr")
				}
				return nil
			}}
		}
		res, err := recoverOwnedFrom(t, attested, watch, order([]ownedEntry{
			{path: at("home"), uid: testUser, mode: 0o755},
			{path: at("home/a"), link: at("system"), uid: testUser},
			{path: at("home/a/lib"), link: "gone", uid: testUser},
			{path: at("home/other"), content: "other", uid: -1},
		})...)
		if err != nil || res.Status != "completed" || !watched {
			t.Fatalf("%v, %v, %+v", err, watched, res)
		}
		wantLinkTo(t, at("system/lib"), "usr")
	})
}

// A link that carries stays also when it is recorded under another name,
// whether the machine has it or not.
func TestRecoveryLinks_ALinkThatCarriesStaysUnderAllNames(t *testing.T) {
	for _, stands := range []bool{false, true} {
		t.Run(fmt.Sprintf("stands=%v", stands), func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				m := ownersOnMachine(t)
				m.folder(t, at("data/u"), fmt.Sprint(testUser))
				m.folder(t, at("data/u/d"), fmt.Sprint(testUser))
				if stands {
					folderLinkOrSkip(t, "d", at("data/u/a"))
				}
				for range 2 {
					res := recoverOwned(t, attested, order([]ownedEntry{
						{path: at("alias"), link: at("data"), uid: 0},
						{path: at("data/u"), uid: testUser, mode: 0o755},
						{path: at("data/u/a"), link: "d", uid: testUser},
						{path: at("data/u/a/x"), content: "x", uid: -1},
						{path: at("alias/u"), uid: testUser, mode: 0o755},
						{path: at("alias/u/a"), link: "d", uid: testUser},
					})...)
					if res.Status != "completed" || linkNotes(res) != "" {
						t.Fatalf("%+v", res)
					}
					wantLinkTo(t, at("data/u/a"), "d")
					wantFile(t, at("data/u/d/x"), "x")
				}
			})
		})
	}
}

// A folder of the machine is not taken for one that this recovery filled.
func TestRecoveryLinks_ALateLinkMeetsAFolderOfTheMachine(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		m.folder(t, at("home"), fmt.Sprint(testUser))
		m.folder(t, at("system"), systemOwner)
		m.folder(t, at("home/a/sub/b"), systemOwner)
		if err := os.WriteFile(at("home/a/sub/b/own"), []byte("own"), 0o600); err != nil {
			t.Fatal(err)
		}
		res, _ := recoverOwnedFrom(t, attested, func(p providers.BackupProvider) providers.BackupProvider { return p }, order([]ownedEntry{
			{path: at("home"), uid: testUser, mode: 0o755},
			{path: at("home/a"), link: at("gone"), uid: testUser},
			{path: at("home/a/sub"), uid: 0, mode: 0o750},
			{path: at("home/a/sub/b"), link: at("system"), uid: 0},
		})...)
		if res.Status != "partial" || res.FailedFiles != 1 || strings.Contains(linkNotes(res), at("home/a/sub/b")) {
			t.Fatalf("%+v", res)
		}
		wantFile(t, at("home/a/sub/b/own"), "own")
	})
}

// A folder entry whose place is a link changes nothing at the folder behind.
func TestRecoveryLinks_AFolderEntryKeepsTheModeBehindALink(t *testing.T) {
	place, link := filepath.Join(t.TempDir(), "place"), filepath.Join(t.TempDir(), "a")
	if err := os.Mkdir(place, 0o700); err != nil {
		t.Fatal(err)
	}
	folderLinkOrSkip(t, place, link)
	before, err := os.Stat(place)
	if err != nil {
		t.Fatal(err)
	}
	ordinary := filepath.Join(t.TempDir(), "ordinary")
	res := recoverOwned(t, false, ownedEntry{path: link, uid: -1, mode: 0o777}, ownedEntry{path: ordinary, uid: -1, mode: 0o750})
	if res.Status != "completed" || res.FilesRestored != 2 {
		t.Fatalf("%+v", res)
	}
	if after, err := os.Stat(place); err != nil || after.Mode() != before.Mode() {
		t.Fatalf("mode %v %v, want %v", after.Mode(), err, before.Mode())
	}
	if info, err := os.Stat(ordinary); err != nil || !info.IsDir() || os.PathSeparator == '/' && info.Mode().Perm() != 0o750 {
		t.Fatalf("an ordinary folder: %v %v", info, err)
	}
}

// Which folders without an entry are the system's for certain.
func TestRecordedFolders_LeftOutAsUsual(t *testing.T) {
	top := t.TempDir()
	at := func(p string) string { return filepath.Join(top, filepath.FromSlash(p)) }
	owned := func(kind, p string, uid int) manifestFile {
		return manifestFile{SourcePath: at(p), Kind: kind, LinkTarget: "x", Owner: &manifestFileOwner{UID: uid}}
	}
	files := []manifestFile{
		owned("symlink", "opt/app/v/cur", 0), owned("dir", "opt/private", 0), // /opt was gone through
		owned("symlink", "sel/cur", 0), // /sel can be the selected folder
		owned("symlink", "opt/link", testUser), owned("symlink", "opt/link/in/cur", 0),
		{SourcePath: at("files/one"), BackupPath: "one"}, owned("symlink", "files/sub/cur", 0), // a file can be selected itself
	}
	r := &recoveryLinks{}
	r.each = func(visit func(recordedLink) error) error {
		for i := range files {
			if f := &files[i]; f.Kind == "symlink" {
				if err := visit(recordedLink{dest: f.SourcePath, target: "x", file: f}); err != nil {
					return err
				}
			}
		}
		return nil
	}
	folders, err := r.recordedFolders(files)
	if err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]bool{"opt/app/v": true, "opt/app": true, "opt": false, "sel": false, "opt/link": false, "opt/link/in": false, "files/sub": false} {
		if got := r.leftOutAsUsual(folders, at(p)); got != want {
			t.Errorf("%s = %v", p, got)
		}
	}
}
