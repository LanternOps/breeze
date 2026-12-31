package bmr

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"runtime"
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
	way                 *backup.PathUsers // who can exchange the way to a link
	mode                os.FileMode       // of a folder
	placeholder         bool              // a folder whose content the backup left out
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
		f.PathUsers, f.Placeholder = e.way, e.placeholder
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
	withoutTheHost(t)
	return RunRecoveryContext(t.Context(), cfg, around(fx.provider))
}

// machineOwners makes folders and links belong to others for the test. What
// else is there, and what the recovery creates, belongs to the system.
type machineOwners map[string]string // path -> owner

func ownersOnMachine(t *testing.T) machineOwners {
	t.Helper()
	m, orig := machineOwners{}, ownerOf
	ownerOf = func(name string) string {
		info, err := os.Lstat(name)
		if err != nil {
			return unknownOwner
		}
		for p, owner := range m {
			if known, err := os.Lstat(p); err == nil && os.SameFile(info, known) {
				return owner
			}
		}
		return systemOwner
	}
	t.Cleanup(func() { ownerOf = orig })
	return m
}

func (m machineOwners) folder(t *testing.T, name, owner string) {
	t.Helper()
	if err := os.MkdirAll(name, 0o755); err != nil {
		t.Fatal(err)
	}
	m[name] = owner
}

func (m machineOwners) link(t *testing.T, target, name, owner string) {
	t.Helper()
	folderLinkOrSkip(t, target, name)
	m[name] = owner
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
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

// Which recorded links carry the content below them, and which give way to an
// ordinary folder. A link that stands stays, and refuses content instead.
func TestRecoveryLinks_WhichLinksCarry(t *testing.T) {
	const user, none = testUser, -1
	owner := func(uid int) string { return recordedOwner(&manifestFileOwner{UID: uid}) }
	for _, c := range []struct {
		name         string
		link, folder int  // recorded owners
		walked       bool // the backup went through the folder above home
		// owners on the machine, none: missing
		stands, home, place int
		carries             bool
	}{
		{name: "the system's link", stands: none, carries: true},
		{name: "the system's link, nothing there", stands: none, home: none, place: none, carries: true},
		{name: "the system's link, folder left out as usual", folder: none, walked: true, stands: none, home: none, place: none, carries: true},
		{name: "the system's link in the selected folder", folder: none, stands: none},
		{name: "the system's link to a service's folder", stands: none, place: 33, carries: true},
		{name: "the system's link in a user's folder", folder: user, stands: none},
		{name: "a user's link to his folder", link: user, folder: user, stands: none, home: user, place: user, carries: true},
		{name: "a user's link to his folder, home missing", link: user, folder: user, stands: none, home: none, place: user, carries: true},
		{name: "a user's link in the system's folder to his folder", link: user, stands: none, place: user, carries: true},
		{name: "a user's link in the system's folder to the system's folder", link: user, stands: none},
		{name: "a user's link to the system's folder", link: user, folder: user, stands: none, home: user},
		{name: "a user's link to the system's folder, home missing", link: user, folder: user, stands: none, home: none},
		{name: "a user's link to another user's folder", link: user, folder: user, stands: none, home: user, place: 33},
		{name: "a user's link, place missing", link: user, folder: user, stands: none, home: user, place: none},
		{name: "a user's link, nothing there", link: user, folder: user, stands: none, home: none, place: none},
		{name: "no owner recorded", link: none, folder: none, stands: none},
		{name: "no owner recorded, nothing there", link: none, folder: none, stands: none, home: none, place: none},
		{name: "no owner recorded, a user's folder and place", link: none, folder: none, stands: none, home: user, place: user},

		{name: "the system's link stands", carries: true},
		{name: "the system's link stands, place missing", place: none, carries: true},
		{name: "the system's link stands, recorded in a user's folder", folder: user},
		{name: "a user's link stands", link: user, folder: user, stands: user, home: user},
		{name: "a user's link stands, put there by a recovery", link: user, folder: user},
		{name: "a user's link stands, to his folder", link: user, folder: user, stands: user, home: user, place: user, carries: true},
		{name: "a link stands without a record, the system's", link: none, folder: none, carries: true},
		{name: "a link stands without a record, a user's", link: none, folder: none, stands: user, home: user},
		{name: "a link stands without a record, a user's in the system's folder", link: none, folder: none, stands: user},
		{name: "a link stands without a record, the system's in a user's folder", link: none, folder: none, home: user},
		{name: "a link stands without a record, a user's, to his folder", link: none, folder: none, stands: user, home: user, place: user, carries: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				m := ownersOnMachine(t)
				home, place := filepath.Join(root, "home"), filepath.Join(root, "place")
				link := filepath.Join(home, "a")
				for name, uid := range map[string]int{home: c.home, place: c.place} {
					if uid != none {
						m.folder(t, name, owner(uid))
					}
				}
				if c.stands != none {
					m.link(t, place, link, owner(c.stands))
				}
				entries := []ownedEntry{
					{path: link, link: place, uid: c.link},
					{path: filepath.Join(link, "x"), content: "x", uid: none},
					{path: filepath.Join(link, "deep", "y"), content: "y", uid: none},
				}
				if c.folder != none {
					entries = append(entries, ownedEntry{path: home, uid: c.folder, mode: 0o755})
				}
				if c.walked {
					entries = append(entries, ownedEntry{path: filepath.Join(root, "private"), mode: 0o700})
				}
				for run := 1; run <= 2; run++ {
					res := recoverOwned(t, attested, order(entries)...)
					_, err := os.Lstat(filepath.Join(place, "x"))
					if c.carries != (err == nil) {
						t.Fatalf("run %d: content at the place: %v, %+v", run, err, res)
					}
					if !c.carries && c.stands != none {
						said := strings.Join(res.Warnings, "\n")
						if res.Status != "partial" || res.FailedFiles != 2 || !strings.Contains(said, "the link "+link+" leads to "+place) {
							t.Fatalf("run %d: %+v", run, res)
						}
						wantLinkTo(t, link, place)
						continue
					}
					if res.Status != "completed" || res.FailedFiles != 0 {
						t.Fatalf("run %d: %+v", run, res)
					}
					wantFile(t, filepath.Join(link, "x"), "x")
					wantFile(t, filepath.Join(link, "deep", "y"), "y")
					if c.carries {
						wantLinkTo(t, link, place)
					} else if info, err := os.Lstat(link); err != nil || !info.IsDir() {
						t.Fatalf("run %d: %v %v", run, info, err)
					}
					if gone := strings.Contains(linkNotes(res), link+" (led to "+place+")"); gone == c.carries {
						t.Fatalf("run %d: notes %q", run, linkNotes(res))
					}
				}
			})
		})
	}
}

// users is what a snapshot records about the way to a link.
func users(uids ...int) *backup.PathUsers {
	return &backup.PathUsers{UIDs: append([]int{}, uids...)}
}

// Everybody who could exchange the way to a link counts as its maker when the
// recovery creates it. Records that contradict each other, or that nobody could
// read, name nobody. Without a record the entries of the folders on the way
// count.
//
// A link that stands (stays) is another matter. The recovery did not put it
// there, so who could have done that on the backed-up machine says nothing:
// here it is the system's, in a folder of the system, by its entry and on this
// machine. It carries as before the way was recorded, also where its folder lies
// in a user's home or in one that is open to all. Only the entries of the link
// and of its own folder count, so only the case where these name two owners of
// the folder refuses.
func TestRecoveryLinks_TheRecordedWayToALink(t *testing.T) {
	const user, second = testUser, testUser + 1
	unread := &backup.PathUsers{Unknown: true}
	walked := ownedEntry{path: "private", mode: 0o700} // the backup went through the folder above home
	folder := func(path string, uid int) ownedEntry { return ownedEntry{path: path, uid: uid, mode: 0o755} }
	for _, c := range []struct {
		name           string
		way            []*backup.PathUsers // by the entries of the link
		others         []ownedEntry
		place          int  // its owner on the machine; the folders above the link are the system's
		creates, stays bool // carries when the recovery creates it, or finds it
	}{
		{name: "only the system", way: []*backup.PathUsers{users()}, creates: true, stays: true},
		{name: "a user", way: []*backup.PathUsers{users(user)}, stays: true},
		{name: "a user, and his place", way: []*backup.PathUsers{users(user)}, place: user, creates: true, stays: true},
		{name: "a user, and no entry below a folder with entries", way: []*backup.PathUsers{users(user)}, others: []ownedEntry{walked}, stays: true},
		{name: "two users", way: []*backup.PathUsers{users(user, second)}, stays: true},
		{name: "two users, the place of the first", way: []*backup.PathUsers{users(user, second)}, place: user, stays: true},
		{name: "two users, the place of the second", way: []*backup.PathUsers{users(user, second)}, place: second, stays: true},
		{name: "not read", way: []*backup.PathUsers{unread}, stays: true},
		{name: "not read, below a folder with entries", way: []*backup.PathUsers{unread}, others: []ownedEntry{walked, folder("home", 0)}, stays: true},
		{name: "not recorded", way: []*backup.PathUsers{nil}, stays: true},
		{name: "recorded once of two", way: []*backup.PathUsers{nil, users()}, creates: true, stays: true},
		{name: "two answers", way: []*backup.PathUsers{users(), users(user)}, stays: true},
		{name: "two answers, a user's place", way: []*backup.PathUsers{users(user), users()}, place: user, stays: true},
		{name: "read once of two", way: []*backup.PathUsers{unread, users()}, stays: true},
		{name: "somebody else by the entry of the folder", way: []*backup.PathUsers{users()}, others: []ownedEntry{folder("home", user)}, place: user, stays: true},
		{name: "somebody else by an entry further up", way: []*backup.PathUsers{users()}, others: []ownedEntry{folder(".", user)}, place: user, stays: true},
		{name: "the same by the entries", way: []*backup.PathUsers{users(user)}, others: []ownedEntry{folder("home", user)}, place: user, creates: true, stays: true},

		{name: "older, a user further up", way: []*backup.PathUsers{nil}, others: []ownedEntry{folder(".", user), walked}, stays: true},
		{name: "older, a user further up, his place", way: []*backup.PathUsers{nil}, others: []ownedEntry{folder(".", user), walked}, place: user, creates: true, stays: true},
		{name: "older, two users", way: []*backup.PathUsers{nil}, others: []ownedEntry{folder(".", second), folder("home", user)}, place: user, stays: true},
		{name: "older, a user further up, no entry between", way: []*backup.PathUsers{nil}, others: []ownedEntry{folder(".", user)}, stays: true},
		{name: "older, two owners of the folder", way: []*backup.PathUsers{nil}, others: []ownedEntry{folder("home", user), folder("home", 0)}},
		{name: "older, two owners further up", way: []*backup.PathUsers{nil}, others: []ownedEntry{folder(".", user), folder(".", 0), folder("home", 0)}, place: user, stays: true},
	} {
		for _, stands := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s stands=%v", c.name, stands), func(t *testing.T) {
				inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
					root := t.TempDir()
					symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
					m := ownersOnMachine(t)
					place, link := filepath.Join(root, "place"), filepath.Join(root, "home", "a")
					m.folder(t, place, recordedOwner(&manifestFileOwner{UID: c.place}))
					m.folder(t, filepath.Dir(link), systemOwner)
					carries := c.creates
					if stands {
						m.link(t, place, link, systemOwner)
						carries = c.stays
					}
					entries := []ownedEntry{{path: filepath.Join(link, "x"), content: "x", uid: -1}}
					for _, way := range c.way {
						entries = append(entries, ownedEntry{path: link, link: place, way: way})
					}
					for _, e := range c.others {
						e.path = filepath.Join(root, e.path)
						entries = append(entries, e)
					}
					res := recoverOwned(t, attested, order(entries)...)
					if _, err := os.Lstat(filepath.Join(place, "x")); carries != (err == nil) {
						t.Fatalf("content at the place: %v, %+v", err, res)
					}
					want := "completed"
					if stands && !carries {
						want = "partial"
					} else {
						if data, err := os.ReadFile(filepath.Join(link, "x")); err != nil || string(data) != "x" {
							t.Fatalf("content = %q %v", data, err)
						}
					}
					if named := strings.Contains(strings.Join(res.Warnings, "\n"), link); res.Status != want || named == carries {
						t.Fatalf("%+v", res)
					}
				})
			})
		}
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
		make    func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry
		content string // at this path
		carried string // and at this one, or nothing at all in "system"
	}{
		{"a link below a link that gives way", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("home/a"), link: at("gone"), uid: testUser},
				{path: at("home/a/sub"), uid: 0, mode: 0o750},
				{path: at("home/a/sub/b"), link: at("system"), uid: 0},
				{path: at("home/a/sub/b/x"), content: "x", uid: -1},
			}
		}, "home/a/sub/b/x", ""},
		{"a user's link through his other link", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("home/a"), link: "b", uid: testUser},
				{path: at("home/b"), link: at("system"), uid: testUser},
				{path: at("home/a/x"), content: "x", uid: -1},
			}
		}, "home/a/x", ""},
		{"the system's link through a user's link", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			return []ownedEntry{
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("srv/w"), link: at("home/b"), uid: 0},
				{path: at("home/b"), link: at("system"), uid: testUser},
				{path: at("srv/w/x"), content: "x", uid: -1},
			}
		}, "srv/w/x", ""},
		{"a link of the machine is replaced by the recorded one", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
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
		{"a user's link that is recorded under another name too", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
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
		{"a user's link with content under another name", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("data/home/u"), uid: testUser, mode: 0o755},
				{path: at("data/home/u/a"), link: at("system"), uid: testUser},
				{path: at("data/home/u/a"), link: at("system"), uid: testUser}, // recorded again
				{path: at("data/home/u/b"), link: at("system"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, "home/u/a/x", ""},
		{"a user's link below a link that carries, with content under the other name", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("home/u"), uid: testUser, mode: 0o755},
				{path: at("home/u/a"), link: at("system"), uid: testUser},
				{path: at("data/home/u/a/x"), content: "x", uid: -1},
			}
		}, "data/home/u/a/x", ""},
		{"a link below one that gives way, with content under another name", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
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
		{"another link stands where a user's link belongs", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			folderLinkOrSkip(t, at("system"), at("data/home/u/a"))
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("data/home/u"), uid: testUser, mode: 0o755},
				{path: at("data/home/u/a"), link: at("data"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, "home/u/a/x", ""},
		{"a user's link below a link that only the machine has", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			folderLinkOrSkip(t, at("data/home"), at("home"))
			return []ownedEntry{
				{path: at("data/home/u"), uid: testUser, mode: 0o755},
				{path: at("data/home/u/a"), link: at("system"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, "home/u/a/x", ""},
		{"a user's link to his folder with content under another name", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/home/u"), user)
			m.folder(t, at("disk/u"), user)
			return []ownedEntry{
				{path: at("home"), link: at("data/home"), uid: 0},
				{path: at("data/home/u"), uid: testUser, mode: 0o755},
				{path: at("data/home/u/a"), link: at("disk/u"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, "home/u/a/x", "disk/u/x"},
		{"a user's release folders", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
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
		{"the system's links, one through the other", func(t *testing.T, _ machineOwners, at func(string) string) []ownedEntry {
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
				entries := order(append(c.make(t, m, at), ownedEntry{path: root, mode: 0o755}))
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

// Content that a link of the machine would carry to a foreign place does not
// pass it. It is refused, or lies under its own name when the recorded link is
// back or gave way.
func TestRecoveryLinks_WhatStandingLinksRefuse(t *testing.T) {
	user := fmt.Sprint(testUser)
	for _, c := range []struct {
		name  string
		make  func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry
		links map[string]string // they stand before and after
		said  string
		lies  string // the content that is not refused
	}{
		{"the system's link through a user's link that nobody recorded", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.link(t, at("home/b"), at("srv/w"), systemOwner)
			m.link(t, at("system"), at("home/b"), user)
			return []ownedEntry{{path: at("srv/w"), link: at("home/b"), uid: 0}, {path: at("srv/w/x"), content: "x", uid: -1}}
		}, map[string]string{"srv/w": "home/b", "home/b": "system"}, "the link @srv/w leads to @home/b", ""},
		{"a user's link, with content under another name", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/u"), user)
			m.link(t, at("system"), at("data/u/a"), user)
			m.link(t, at("data"), at("home"), systemOwner)
			return []ownedEntry{
				{path: at("home"), link: at("data"), uid: 0},
				{path: at("data/u"), uid: testUser, mode: 0o755},
				{path: at("data/u/a"), link: at("system"), uid: testUser},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, map[string]string{"home": "data", "data/u/a": "system"}, "the link @data/u/a leads to @system", ""},
		{"the system's link through a user's link that is missing", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("home"), user)
			m.link(t, at("home/b"), at("srv/w"), systemOwner)
			return []ownedEntry{
				{path: at("srv/w"), link: at("home/b"), uid: 0},
				{path: at("home"), uid: testUser, mode: 0o755},
				{path: at("home/b"), link: at("system"), uid: testUser},
				{path: at("srv/w/x"), content: "x", uid: -1},
			}
		}, map[string]string{"srv/w": "home/b"}, "", "srv/w/x"},
		{"another link of a user, with content under its own and another name", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/u"), user)
			m.link(t, at("system"), at("data/u/a"), user)
			m.link(t, at("data"), at("home"), systemOwner)
			return []ownedEntry{
				{path: at("data/u"), uid: testUser, mode: 0o755},
				{path: at("data/u/a"), link: at("moved"), uid: testUser},
				{path: at("data/u/a/y"), content: "y", uid: -1},
				{path: at("home/u/a/x"), content: "x", uid: -1},
			}
		}, map[string]string{"home": "data"}, "", "home/u/a/x"},
		{"another link of a user, and the folder of the recorded one is missing", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data"), systemOwner)
			m.link(t, at("system"), at("data/a"), user)
			m.link(t, at("data"), at("alias"), systemOwner)
			// The content comes first in both orders: a carrier waits for it.
			return []ownedEntry{
				{path: at("data/a"), link: at("disk"), uid: 0},
				{path: at("data/a/y"), content: "y", uid: -1},
				{path: at("alias/a/x"), content: "x", uid: -1},
			}
		}, map[string]string{"alias": "data", "data/a": "disk"}, "", "alias/a/x"},
		{"a user's link that is recorded behind a carrier", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/u"), user)
			m.link(t, at("system"), at("data/u/a"), user)
			return []ownedEntry{
				{path: at("home"), link: at("data"), uid: 0},
				{path: at("home/u"), uid: testUser, mode: 0o755},
				{path: at("home/u/a"), link: at("system"), uid: testUser},
				{path: at("data/u/a/x"), content: "x", uid: -1},
			}
		}, map[string]string{"data/u/a": "system"}, "the link @home/u/a leads to @system", ""},
		{"another link where one belongs that is recorded behind a carrier", func(t *testing.T, m machineOwners, at func(string) string) []ownedEntry {
			m.folder(t, at("data/u"), systemOwner)
			m.link(t, at("system"), at("data/u/a"), systemOwner)
			return []ownedEntry{
				{path: at("home"), link: at("data"), uid: 0},
				{path: at("home/u"), uid: 0, mode: 0o755},
				{path: at("home/u/a"), link: at("moved"), uid: 0},
				{path: at("data/u/a/x"), content: "x", uid: -1},
			}
		}, map[string]string{"home/u/a": "moved"}, "", "data/u/a/x"},
	} {
		t.Run(c.name, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				m := ownersOnMachine(t)
				m.folder(t, at("system"), systemOwner)
				entries := order(append(c.make(t, m, at), ownedEntry{path: root, mode: 0o755}))
				res := recoverOwned(t, attested, entries...)
				said := strings.ReplaceAll(filepath.ToSlash(strings.Join(res.Warnings, "\n")), filepath.ToSlash(root)+"/", "@")
				if c.lies != "" {
					if res.Status != "completed" {
						t.Fatalf("%+v", res)
					}
					wantFile(t, at(c.lies), "x")
				} else if res.Status != "partial" || res.FailedFiles != 1 || !strings.Contains(said, c.said) {
					t.Fatalf("%+v, want %q", res, c.said)
				}
				wantNothingIn(t, at("system"))
				for name, target := range c.links {
					wantLinkTo(t, at(name), at(target))
				}
			})
		})
	}
}

// Another link stands where a recorded one belongs. Content goes through it
// only if it may, also under another name of the place, and it gives way to
// the recorded link if that one may carry the content.
func TestRecoveryLinks_AnotherLinkAtARecordedPlace(t *testing.T) {
	m := ownersOnMachine(t)
	anotherLinkAtARecordedPlace(t, func(_ *testing.T, name string, uid int) {
		m[name] = recordedOwner(&manifestFileOwner{UID: uid})
	})
}

func anotherLinkAtARecordedPlace(t *testing.T, own func(t *testing.T, name string, uid int)) {
	const user, none = testUser, -1
	type link struct {
		uid int
		to  string
	}
	for _, c := range []struct {
		name             string
		folder           int // owner of the folder with the link
		recorded, stands link
		own, alias       string // the places for x after run 1, under the link's own name and under another one
		again            string // and under the other name after run 2, if not the same
	}{
		{name: "a user's to the system's folder, his own recorded", folder: user, recorded: link{user, "his"}, stands: link{user, "system"}, own: "his", alias: "his"},
		{name: "a user's to the system's folder, another one recorded", folder: user, recorded: link{user, "system2"}, stands: link{user, "system"}, own: "data/f/a", alias: "data/f/a"},
		{name: "a user's to the system's folder, no owner recorded", folder: user, recorded: link{none, "his"}, stands: link{user, "system"}, own: "data/f/a", alias: "data/f/a"},
		{name: "a user's to the system's folder, the system's recorded", recorded: link{0, "disk"}, stands: link{user, "system"}, own: "disk", alias: "disk"},
		{name: "a user's to his folder, his own recorded", folder: user, recorded: link{user, "his"}, stands: link{user, "his2"}, own: "his", alias: "his his2", again: "his"},
		{name: "a user's to his folder, one to the system's recorded", folder: user, recorded: link{user, "system"}, stands: link{user, "his2"}, own: "data/f/a", alias: "data/f/a"},
		{name: "the system's, a user's recorded", folder: user, recorded: link{user, "his"}, stands: link{0, "disk"}, own: "his", alias: "his"},
		{name: "the system's, his own recorded", recorded: link{0, "disk"}, stands: link{0, "disk2"}, own: "disk", alias: "disk disk2", again: "disk"},
		{name: "a user's that leads nowhere", folder: user, recorded: link{user, "his"}, stands: link{user, "gone"}, own: "his", alias: "his"},
		{name: "a user's that leads to itself", folder: user, recorded: link{user, "his"}, stands: link{user, "data/f/a"}, own: "his", alias: "his"},
	} {
		for _, alias := range []string{"none", "of the machine", "recorded", "recorded and there"} {
			t.Run(c.name+", other name "+alias, func(t *testing.T) {
				inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
					root := t.TempDir()
					at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
					for name, uid := range map[string]int{"data/f": c.folder, "his": user, "his2": user, "disk": 33, "disk2": 33, "system": 0, "system2": 0} {
						check(t, os.MkdirAll(at(name), 0o755))
						own(t, at(name), uid)
					}
					folderLinkOrSkip(t, at(c.stands.to), at("data/f/a"))
					own(t, at("data/f/a"), c.stands.uid)
					want, again, x := c.own, c.own, at("data/f/a/x")
					entries := []ownedEntry{{path: root, mode: 0o755}, {path: at("data/f/a"), link: at(c.recorded.to), uid: c.recorded.uid}}
					if c.recorded.uid != none {
						entries = append(entries, ownedEntry{path: at("data/f"), uid: c.folder, mode: 0o755})
					}
					if alias != "none" {
						want, again, x = c.alias, c.alias, at("alias/f/a/x")
						if c.again != "" {
							again = c.again
						}
						if alias != "recorded" {
							folderLinkOrSkip(t, at("data"), at("alias"))
						}
						if alias != "of the machine" {
							entries = append(entries, ownedEntry{path: at("alias"), link: at("data"), uid: 0})
						}
					}
					entries = append(entries, ownedEntry{path: x, content: "x", uid: none})
					for run, want := range []string{want, again} {
						res := recoverOwned(t, attested, order(entries)...)
						if res.Status != "completed" || res.FailedFiles != 0 {
							t.Fatalf("run %d: %+v", run+1, res)
						}
						wantNothingIn(t, at("system"), at("system2"))
						if !slices.ContainsFunc(strings.Fields(want), func(p string) bool { return fileExists(at(p + "/x")) }) {
							t.Fatalf("run %d: nothing at %s, %+v", run+1, want, res)
						}
					}
				})
			})
		}
	}
}

func fileExists(name string) bool {
	info, err := os.Lstat(name)
	return err == nil && info.Mode().IsRegular()
}

// No link comes back behind a link that content may not pass. It is refused
// like its content, or waits until another link has given way.
func TestRecoveryLinks_NoLinkIsPutBehindAUsersLink(t *testing.T) {
	user := fmt.Sprint(testUser)
	for _, recorded := range []string{"system", "gone"} {
		t.Run("recorded to "+recorded, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				m := ownersOnMachine(t)
				m.folder(t, at("data/u"), user)
				m.folder(t, at("his"), user)
				m.folder(t, at("system"), systemOwner)
				m.link(t, at("system"), at("data/u/a"), user)
				m.link(t, at("data"), at("alias"), systemOwner)
				res := recoverOwned(t, attested, order([]ownedEntry{
					{path: root, mode: 0o755},
					{path: at("data/u"), uid: testUser, mode: 0o755},
					{path: at("data/u/a"), link: at(recorded), uid: testUser},
					{path: at("data/u/a/z"), content: "z", uid: -1},
					{path: at("alias/u/a"), uid: testUser, mode: 0o755},
					{path: at("alias/u/a/b"), link: at("his"), uid: testUser},
					{path: at("alias/u/a/b/x"), content: "x", uid: -1},
				})...)
				wantNothingIn(t, at("system"))
				if said := strings.Join(res.Warnings, "\n"); recorded == "gone" {
					wantFile(t, at("his/x"), "x")
				} else if res.Status != "partial" || !strings.Contains(said, "leads to "+at("system")) || !strings.Contains(said, at("alias/u/a/b")) {
					t.Fatalf("%+v", res)
				}
			})
		})
	}
}

// A link that only looks like the recorded one is another link: `..` counts
// from where the link really stands.
func TestRecoveryLinks_AnotherLinkThatLooksLikeTheRecordedOne(t *testing.T) {
	user := fmt.Sprint(testUser)
	for _, content := range []string{"home/u/a/x", "disk/deep/u/a/x"} {
		t.Run(content, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				m := ownersOnMachine(t)
				m.folder(t, at("disk/deep/u"), user)
				m.folder(t, at("system"), systemOwner)
				m.folder(t, at("disk/system"), systemOwner)
				m.link(t, at("disk/deep"), at("home"), systemOwner)
				m.link(t, at("system"), at("disk/deep/u/a"), user)
				res := recoverOwned(t, attested, order([]ownedEntry{
					{path: root, mode: 0o755},
					{path: at("home/u"), uid: testUser, mode: 0o755},
					{path: at("home/u/a"), link: filepath.FromSlash("../../system"), uid: testUser},
					{path: at(content), content: "x", uid: -1},
				})...)
				if res.Status != "completed" || !strings.Contains(linkNotes(res), at("home/u/a")) {
					t.Fatalf("%+v", res)
				}
				wantFile(t, at("disk/deep/u/a/x"), "x")
				wantNothingIn(t, at("system"), at("disk/system"))
			})
		})
	}
}

// A link that this recovery puts in place can move the place of another
// recorded one. Each such place is judged, before and after that.
func TestRecoveryLinks_ARestoredLinkMovesThePlaceOfAnother(t *testing.T) {
	m := ownersOnMachine(t)
	restoredLinkMovesAPlace(t, func(_ *testing.T, name string, uid int) {
		m[name] = recordedOwner(&manifestFileOwner{UID: uid})
	})
}

func restoredLinkMovesAPlace(t *testing.T, own func(t *testing.T, name string, uid int)) {
	for _, c := range []struct{ name, stands, content, want string }{
		// The link belongs at disk2/u/a when the content comes.
		{"at the place where the link belonged", "disk1/u/a", "disk1/u/a/x", ""},
		{"at the place where the link belongs now", "disk2/u/a", "disk2/u/a/x", "his/x"},
	} {
		for _, attested := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s attested=%v", c.name, attested), func(t *testing.T) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				for name, uid := range map[string]int{"disk1": 0, "disk1/u": testUser, "disk2": 0, "disk2/u": testUser, "his": testUser, "system": 0} {
					check(t, os.MkdirAll(at(name), 0o755))
					own(t, at(name), uid)
				}
				folderLinkOrSkip(t, at("mid"), at("alias")) // Only the machine has it.
				folderLinkOrSkip(t, at("disk1"), at("mid"))
				folderLinkOrSkip(t, at("system"), at(c.stands))
				own(t, at(c.stands), testUser)
				entries := []ownedEntry{
					{path: at("alias/u/f"), content: "f", uid: -1}, // The places are found now.
					{path: at("mid"), link: at("disk2"), uid: 0},
					{path: at(c.content), content: "x", uid: -1},
					{path: at("alias/u/a"), link: at("his"), uid: testUser},
					{path: at("alias/u"), uid: testUser, mode: 0o755},
					{path: root, mode: 0o755},
				}
				res := recoverOwned(t, attested, entries...)
				wantNothingIn(t, at("system"))
				if c.want == "" {
					if said := strings.Join(res.Warnings, "\n"); res.Status != "partial" || res.FailedFiles != 1 || !strings.Contains(said, "leads to "+at("system")) {
						t.Fatalf("%+v", res)
					}
					wantLinkTo(t, at(c.stands), at("system"))
				} else {
					if res.Status != "completed" {
						t.Fatalf("%+v", res)
					}
					wantFile(t, at(c.want), "x")
				}
				wantLinkTo(t, at("disk2/u/a"), at("his"))
			})
		}
	}
}

// noRecordedLink is recoveryLinks.each of a backup without links.
func noRecordedLink(func(recordedLink) error) error { return nil }

// A link is put only at the place it was asked for.
func TestRecoveryLinks_PutAtTheRightPlace(t *testing.T) {
	root := t.TempDir()
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	for _, name := range []string{"disk1", "disk2", "his"} {
		check(t, os.Mkdir(at(name), 0o755))
	}
	folderLinkOrSkip(t, at("disk2"), at("mid"))
	r := &recoveryLinks{each: noRecordedLink}
	l := &recordedLink{dest: at("mid/a"), target: at("his")}
	if err := r.putAt(l, at("disk1/a")); err == nil {
		t.Fatal("put at another place")
	}
	wantNothingIn(t, at("disk1"), at("disk2"))
	real, err := filepath.EvalSymlinks(at("disk2"))
	check(t, err)
	check(t, r.putAt(l, filepath.Join(real, "a")))
	wantLinkTo(t, at("disk2/a"), at("his"))
}

// The place of a recorded link can lie behind a late one, which is not there
// yet when the content comes.
func TestRecoveryLinks_ALinkBehindALateLink(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		m.folder(t, at("data/f"), fmt.Sprint(testUser))
		m.folder(t, at("data/g"), "4712")
		m.folder(t, at("gone"), systemOwner)
		m.link(t, at("data"), at("alias"), systemOwner)
		m.link(t, at("data/f/b"), at("data/f/a"), fmt.Sprint(testUser))
		m.link(t, at("gone"), at("data/g/a"), "4712")
		for run := 1; run <= 2; run++ {
			res := recoverOwned(t, attested, order([]ownedEntry{
				{path: at("alias/g/a/s/y"), content: "y", uid: -1},
				{path: at("data/f/a/a"), link: at("data/f/b"), uid: 4712},
				{path: at("alias/f"), uid: testUser, mode: 0o755},
				{path: at("alias/f/a"), link: at("data/f/b"), uid: testUser},
				{path: at("alias/f/b"), link: at("data/g"), uid: testUser},
				{path: at("alias/f/a/s/y"), content: "y", uid: -1},
				{path: root, mode: 0o755},
			})...)
			wantNothingIn(t, at("gone"))
			if said := strings.Join(res.Warnings, "\n"); res.Status != "partial" || !strings.Contains(said, at("alias/g/a/s/y")) {
				t.Fatalf("run %d: %+v", run, res)
			}
		}
	})
}

// A link that comes late gives way when another recorded link belongs behind
// it, so that one never gets to where the late link leads. What stands there
// is not refused for its sake, but it is judged.
func TestRecoveryLinks_AStandingLinkWhereALateLinkLeads(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		for _, c := range []struct{ folder, link, disk, status string }{
			{systemOwner, systemOwner, systemOwner, "completed"},
			{fmt.Sprint(testUser), fmt.Sprint(testUser), fmt.Sprint(testUser), "completed"},
			{fmt.Sprint(testUser), fmt.Sprint(testUser), systemOwner, "partial"},
			{fmt.Sprint(testUser), systemOwner, systemOwner, "partial"},
		} {
			root := t.TempDir()
			at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
			symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
			m := ownersOnMachine(t)
			m.folder(t, at("d1"), c.folder)
			m.folder(t, at("d2/u"), fmt.Sprint(testUser))
			m.folder(t, at("disk"), c.disk)
			m.folder(t, at("his"), fmt.Sprint(testUser))
			m.link(t, at("d2"), at("alias"), systemOwner)
			m.link(t, at("disk"), at("d1/b"), c.link)
			for run := 1; run <= 2; run++ {
				res := recoverOwned(t, attested, order([]ownedEntry{
					{path: root, mode: 0o755},
					{path: at("d2/u"), uid: testUser, mode: 0o755},
					{path: at("alias/u/late"), link: at("d1"), uid: 4712},
					{path: at("d2/u/late/b"), link: at("his"), uid: testUser},
					{path: at("d1/b/x"), content: "x", uid: -1},
				})...)
				if res.Status != c.status {
					t.Fatalf("%+v, run %d: %+v", c, run, res)
				}
				wantLinkTo(t, at("d1/b"), at("disk"))
				wantLinkTo(t, at("d2/u/late/b"), at("his"))
				if c.status == "partial" {
					wantNothingIn(t, at("disk"))
				} else {
					wantFile(t, at("disk/x"), "x")
				}
			}
		}
	})
}

// The way to a recorded link can pass another one that is still to come, of
// any kind. What stands at its place is judged before that one is there.
func TestRecoveryLinks_AStandingLinkBehindALinkToCome(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		for _, field := range []bool{false, true} {
			root := t.TempDir()
			at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
			symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
			m := ownersOnMachine(t)
			m.folder(t, at("data/f"), fmt.Sprint(testUser))
			m.folder(t, at("data2"), systemOwner)
			m.folder(t, at("system"), systemOwner)
			m.folder(t, at("place"), "4712")
			m.link(t, at("data2"), at("alias"), systemOwner)
			m.link(t, at("system"), at("data/f/a"), fmt.Sprint(testUser))
			only := func(uids ...int) *backup.PathUsers {
				if !field {
					return nil
				}
				return users(uids...)
			}
			res := recoverOwned(t, attested, order([]ownedEntry{
				{path: at("data/f/a/x"), content: "x", uid: -1},
				{path: at("alias/f/a"), link: at("place"), uid: 4712, way: only(testUser)},
				{path: at("alias/f/y"), content: "y", uid: -1},
				{path: at("alias"), link: at("mid"), uid: 0, way: only()},
				{path: at("mid"), link: at("data"), uid: 0, way: only()},
				{path: root, mode: 0o755},
			})...)
			wantNothingIn(t, at("system"))
			if said := strings.Join(res.Warnings, "\n"); !fileExists(at("data/f/a/x")) && !strings.Contains(said, at("data/f/a/x")) {
				t.Fatalf("field %v: the content is missing without a word: %+v", field, res)
			}
		}
	})
}

// A recorded link comes back and moves the place of another one before any
// content is there. What stands at the first place is judged all the same.
func TestRecoveryLinks_AStandingLinkWhereARecordedOneWas(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root, err := filepath.EvalSymlinks(t.TempDir()) // A link above it would be asked about first.
		check(t, err)
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		m.folder(t, at("data"), systemOwner)
		m.folder(t, at("data2/f"), fmt.Sprint(testUser))
		m.folder(t, at("place"), systemOwner)
		m.folder(t, at("system"), systemOwner)
		m.link(t, at("data2"), at("alias"), systemOwner)
		m.link(t, at("data2"), at("home"), systemOwner)
		m.link(t, at("system"), at("data2/f/b"), fmt.Sprint(testUser))
		res := recoverOwned(t, attested, order([]ownedEntry{
			{path: at("alias"), link: at("data"), way: users()},
			{path: at("alias/f/b"), link: at("place"), way: users()},
			{path: at("alias/f/y"), content: "y", uid: -1},
			{path: at("home"), link: at("data2"), way: users()},
			{path: at("home/f/b/x"), content: "x", uid: -1},
		})...)
		wantNothingIn(t, at("system"))
		if res.Status != "partial" || !strings.Contains(strings.Join(res.Warnings, "\n"), at("home/f/b/x")) {
			t.Fatalf("%+v", res)
		}
	})
}

// Content under another name waits for the recorded link it has to pass. The
// machine has no link there, or another one: that one is replaced, and nothing
// goes through it.
func TestRecoveryLinks_ContentWaitsForTheRecordedLink(t *testing.T) {
	for _, stands := range []string{"nothing", "another link"} {
		for _, below := range []string{"no content below it", "content below it"} {
			for i := range 4 {
				further, missing := i&1 != 0, i&2 != 0
				t.Run(fmt.Sprintf("%s, %s, one more link %v, folder missing %v", stands, below, further, missing), func(t *testing.T) {
					inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
						root := t.TempDir()
						at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
						symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
						m := ownersOnMachine(t)
						m.folder(t, at("srv/app/releases/42"), systemOwner)
						m.folder(t, at("srv/app/releases/43"), systemOwner)
						check(t, os.WriteFile(at("srv/app/releases/43/conf"), []byte("43"), 0o600))
						m.link(t, at("srv/app/current"), at("www"), systemOwner)
						if missing {
							check(t, os.Remove(at("srv/app/releases/42")))
						}
						if stands == "another link" {
							m.link(t, "releases/43", at("srv/app/current"), systemOwner)
						}
						entries := []ownedEntry{
							{path: root, mode: 0o755},
							{path: at("srv"), mode: 0o755},
							{path: at("srv/app"), mode: 0o755},
							{path: at("www/conf"), content: "42", uid: -1},
							{path: at("srv/app/current"), link: "releases/42"},
						}
						if below == "content below it" {
							entries = append(entries, ownedEntry{path: at("srv/app/current/other"), content: "other", uid: -1})
						}
						if further {
							m.link(t, at("www"), at("web"), systemOwner)
							entries[3].path = at("web/conf")
						}
						for run := 1; run <= 2; run++ {
							res := recoverOwned(t, attested, order(slices.Clone(entries))...)
							if res.Status != "completed" || res.FilesRestored != len(entries) {
								t.Fatalf("run %d: %+v", run, res)
							}
							if created := strings.Contains(strings.Join(res.Warnings, "\n"), "1 folder(s) that links lead to did not exist"); created != (missing && run == 1) {
								t.Fatalf("run %d, folder missing %v: %+v", run, missing, res)
							}
							wantLinkTo(t, at("srv/app/current"), filepath.FromSlash("releases/42"))
							wantFile(t, at("srv/app/current/conf"), "42")
							wantFile(t, at("srv/app/releases/43/conf"), "43")
						}
					})
				})
			}
		}
	}
}

// The recorded link that content waits for can lie behind another one, which
// leads nowhere, or in a circle, until that one is back.
func TestRecoveryLinks_ContentWaitsForALinkFurtherOn(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		user := fmt.Sprint(testUser)
		m.folder(t, at("data/u"), user)
		m.folder(t, at("his"), user)
		m.link(t, at("data"), at("alias"), systemOwner)
		m.link(t, at("data/u/b"), at("data/u/a"), user)
		m.link(t, at("data/u/a"), at("data/u/b"), user)
		res := recoverOwned(t, attested, order([]ownedEntry{
			{path: root, mode: 0o755},
			{path: at("data/u"), uid: testUser, mode: 0o755},
			{path: at("data/u/a"), link: at("data/u/b"), uid: testUser},
			{path: at("data/u/b"), link: at("his"), uid: testUser},
			{path: at("alias/u/a/x"), content: "x", uid: -1},
		})...)
		if res.Status != "completed" {
			t.Fatalf("%+v", res)
		}
		wantFile(t, at("his/x"), "x")
	})
}

// A link that comes back moves the place of a late link to one where another
// link stands. Content for that place does not go through the other link.
func TestRecoveryLinks_ALateLinkMovesToAnotherLink(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		user := fmt.Sprint(testUser)
		m.folder(t, at("data/u"), user)
		m.folder(t, at("his"), user)
		m.folder(t, at("system"), systemOwner)
		m.link(t, at("mid"), at("name"), systemOwner)
		m.link(t, at("his"), at("data/u/a"), user)
		res := recoverOwned(t, attested, order([]ownedEntry{
			{path: root, mode: 0o755},
			{path: at("data/u"), uid: testUser, mode: 0o755},
			{path: at("data/u/a/x"), content: "x", uid: -1},
			{path: at("mid"), link: at("data")},
			{path: at("name/u/a"), link: at("system"), uid: testUser},
		})...)
		if res.Status != "completed" || !strings.Contains(linkNotes(res), at("name/u/a")) {
			t.Fatalf("%+v", res)
		}
		wantFile(t, at("data/u/a/x"), "x")
		wantNothingIn(t, at("his"), at("system"))
	})
}

// A late link stays one if the content it is taken for is recorded where
// another late link leads, not at its own place.
func TestRecoveryLinks_ALateLinkBehindALateLinkComesBack(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		m.folder(t, at("d1"), systemOwner)
		m.folder(t, at("d2/u"), fmt.Sprint(testUser))
		m.folder(t, at("system"), systemOwner)
		m.link(t, at("d2"), at("alias"), systemOwner)
		for run := 1; run <= 2; run++ {
			res := recoverOwned(t, attested, order([]ownedEntry{
				{path: root, mode: 0o755},
				{path: at("d2/u"), uid: testUser, mode: 0o755},
				{path: at("alias/u/late"), link: at("d1"), uid: 4712},
				{path: at("d2/u/late/b"), link: at("system"), uid: testUser},
				{path: at("d1/b/x"), content: "x", uid: -1},
			})...)
			if res.Status != "completed" {
				t.Fatalf("run %d: %+v", run, res)
			}
			wantLinkTo(t, at("d2/u/late/b"), at("system"))
			wantFile(t, at("d1/b/x"), "x")
			wantNothingIn(t, at("system"))
		}
	})
}

// A link that gives way becomes a folder also when all content for it, or the
// first, comes through another link, which leads nowhere until then.
func TestRecoveryLinks_ALinkBecomesAFolderBehindAnotherName(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		for i := range 4 {
			content, below := []string{"a", "s/a"}[i&1], i&2 != 0
			root := t.TempDir()
			at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
			symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
			m := ownersOnMachine(t)
			m.folder(t, at("d1/s"), systemOwner)
			m.folder(t, at("system"), systemOwner)
			m.link(t, at("mid"), at("alias"), systemOwner)
			m.link(t, at("d1"), at("mid"), systemOwner)
			for run := 1; run <= 2; run++ {
				entries := []ownedEntry{
					{path: root, mode: 0o755},
					{path: at("alias/" + content), content: "x", uid: -1},
					{path: at("mid"), link: at("system"), uid: testUser},
				}
				if below {
					entries = append(entries, ownedEntry{path: at("mid/l"), link: "nowhere", uid: testUser})
				}
				res := recoverOwned(t, attested, order(entries)...)
				if res.Status != "completed" || !strings.Contains(linkNotes(res), at("mid")) {
					t.Fatalf("%s, below %v, run %d: %+v", content, below, run, res)
				}
				wantFile(t, at("alias/"+content), "x")
				wantFile(t, at("mid/"+content), "x")
				wantNothingIn(t, at("system"))
			}
		}
	})
}

// Content can come through a link of the machine to a folder that only a late
// link brings. The folder does not wait for the link.
func TestRecoveryLinks_TheFolderOfALateLinkComesEarly(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		m := ownersOnMachine(t)
		m.folder(t, at("system"), systemOwner)
		m.link(t, at("new"), at("alias"), systemOwner)
		res := recoverOwned(t, attested, order([]ownedEntry{
			{path: root, mode: 0o755},
			{path: at("new/u/late"), link: at("system"), uid: testUser},
			{path: at("alias/u/x"), content: "x", uid: -1},
		})...)
		if res.Status != "completed" {
			t.Fatalf("%+v", res)
		}
		wantFile(t, at("new/u/x"), "x")
		wantLinkTo(t, at("new/u/late"), at("system"))
	})
}

// Content can come through a link of the machine to a folder that other
// content brings, also if that has to wait for a link itself. A folder that
// comes with the backup is not named as a created one.
func TestRecoveryLinks_ContentWaitsForAFolder(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		for _, recorded := range []bool{false, true} {
			root := t.TempDir()
			at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
			symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
			m := ownersOnMachine(t)
			m.folder(t, at("system"), systemOwner)
			m.link(t, at("new"), at("alias"), systemOwner)
			entries := []ownedEntry{
				{path: root, mode: 0o755},
				{path: at("alias/u/x"), content: "x", uid: -1},
				{path: at("new/u/a"), link: at("system"), uid: testUser},
				{path: at("new/u/a/y"), content: "y", uid: -1},
			}
			if recorded {
				entries = append(entries, ownedEntry{path: at("alias"), link: at("new")})
			}
			res := recoverOwned(t, attested, order(entries)...)
			if res.Status != "completed" || strings.Contains(strings.Join(res.Warnings, "\n"), "were created") {
				t.Fatalf("recorded %v: %+v", recorded, res)
			}
			wantFile(t, at("new/u/x"), "x")
			wantFile(t, at("new/u/a/y"), "y")
			wantNothingIn(t, at("system"))
		}
	})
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
			{path: root, mode: 0o755},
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
		{path: root, mode: 0o755},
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

// Nothing is set aside behind a link that content may not pass, whether it
// stands or not.
func TestRecoveryLinks_NothingIsSetAsideBehindAUsersLink(t *testing.T) {
	for _, stands := range []bool{false, true} {
		t.Run(fmt.Sprintf("stands=%v", stands), func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				m := ownersOnMachine(t)
				m.folder(t, at("home"), fmt.Sprint(testUser))
				m.folder(t, at("system"), systemOwner)
				symlinkOrSkip(t, "usr", at("system/lib"))
				status := "completed"
				if stands {
					m.link(t, at("system"), at("home/a"), fmt.Sprint(testUser))
					status = "partial"
				}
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
					{path: root, mode: 0o755}, // a link that carries: its content comes last
					{path: at("alias"), link: at("disk"), uid: 0},
					{path: at("alias/z"), content: "z", uid: -1},
				})...)
				if err != nil || res.Status != status || !watched {
					t.Fatalf("%v, %v, %+v", err, watched, res)
				}
				wantLinkTo(t, at("system/lib"), "usr")
			})
		})
	}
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
						{path: root, mode: 0o755},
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

// Who can exchange the way to a folder, and which folders without an entry are
// the system's for certain.
func TestWayTo(t *testing.T) {
	top := t.TempDir()
	at := func(p string) string { return filepath.Join(top, filepath.FromSlash(p)) }
	owned := func(kind, p string, uid int) manifestFile {
		return manifestFile{SourcePath: at(p), Kind: kind, LinkTarget: "x", Owner: &manifestFileOwner{UID: uid}}
	}
	held := func(p string, uids ...int) manifestFile {
		f := owned("symlink", p, 0)
		f.PathUsers = &manifestPathUsers{UIDs: append([]int{}, uids...)}
		return f
	}
	files := []manifestFile{
		owned("symlink", "opt/app/v/cur", 0), owned("dir", "opt/private", 0), // /opt was gone through
		owned("symlink", "sel/cur", 0), // /sel can be the selected folder
		owned("symlink", "opt/link", testUser), owned("symlink", "opt/link/in/cur", 0),
		{SourcePath: at("files/one"), BackupPath: "one"}, owned("symlink", "files/sub/cur", 0), // a file can be selected itself
		owned("symlink", "own/two", 0), owned("symlink", "own/sub/cur", 0), // so can a link
		held("top/cur"), held("excluded/u/cur", testUser), owned("dir", "excluded/other", 0), // the links tell
		held("in/theirs/cur", 33, testUser), owned("dir", "in/theirs", testUser), held("both/a"), held("both/b", testUser),
		held("in/changed/cur"), owned("dir", "in/changed", testUser), // the folder's own entry says something else
		held("opt/link/other/cur"), owned("symlink", "sys", 0), held("sys/cur", 33),
		owned("dir", "up/u", testUser), owned("dir", "up/u/a/b", 33), owned("symlink", "up/u/a/b/c/cur", 0), owned("symlink", "up/u/cur", 0),
	}
	files = append(files, manifestFile{SourcePath: at("unread/cur"), Kind: "symlink", PathUsers: &manifestPathUsers{Unknown: true}},
		manifestFile{SourcePath: at("empty/cur"), Kind: "symlink", PathUsers: &manifestPathUsers{}})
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
	user := fmt.Sprint(testUser)
	for p, want := range map[string][]string{"opt/app/v": nil, "opt/app": nil, "opt": {unknownOwner}, "sel": {unknownOwner},
		"opt/link": {user}, "opt/link/in": {user, unknownOwner}, "files/sub": {unknownOwner}, "own/sub": {unknownOwner},
		"top": nil, "excluded/u": {user}, "in/theirs": {"33", user}, "both": {noOwner}, "in/changed": {noOwner}, "opt/link/other": {noOwner}, "sys": {"33"},
		"up/u": {user}, "up/u/a": {user}, "up/u/a/b": {"33", user}, "up/u/a/b/c": {"33", user}, "unread": {noOwner}, "empty": {noOwner}} {
		if got := r.wayTo(folders, at(p)); !slices.Equal(got, want) {
			t.Errorf("%s: %q, want %q", p, got, want)
		}
	}
	if runtime.GOOS != "windows" && len(r.wayTo(folders, "/")) != 0 {
		t.Error("the root of the system is not the system's")
	}
}
