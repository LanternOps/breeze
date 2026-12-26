//go:build !windows

package bmr

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The rule with real accounts: what a recovery puts in a user's folder never
// lands in the system's folder.
func TestRecoveryLinks_WhichLinksCarryWithRealOwners(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("only root can give a folder to another account")
	}
	for _, c := range []struct {
		name    string
		uid     int // owner of the link and of its folder
		place   int // -1: missing
		prepare func(t *testing.T, home, link, place, elsewhere string)
		carries bool
		refused bool
	}{
		{name: "nothing there", uid: testUser},
		{name: "home missing", uid: testUser, prepare: func(t *testing.T, home, _, _, _ string) { check(t, os.RemoveAll(home)) }},
		{name: "empty folder", uid: testUser, prepare: func(t *testing.T, _, link, _, _ string) { check(t, os.Mkdir(link, 0o755)) }},
		{name: "folder with content", uid: testUser, prepare: func(t *testing.T, _, link, _, _ string) {
			check(t, os.Mkdir(link, 0o755))
			check(t, os.WriteFile(filepath.Join(link, "other"), []byte("other"), 0o644))
		}},
		{name: "the same link", uid: testUser, refused: true, prepare: func(t *testing.T, _, link, place, _ string) {
			check(t, os.Symlink(place, link))
			check(t, os.Lchown(link, testUser, testUser))
		}},
		{name: "the same link, put there by a recovery", uid: testUser, refused: true, prepare: func(t *testing.T, _, link, place, _ string) { check(t, os.Symlink(place, link)) }},
		{name: "the same link, to his place", uid: testUser, place: testUser, carries: true, prepare: func(t *testing.T, _, link, place, _ string) { check(t, os.Symlink(place, link)) }},
		{name: "the system's link stands", carries: true, prepare: func(t *testing.T, _, link, place, _ string) { check(t, os.Symlink(place, link)) }},
		{name: "another link", uid: testUser, prepare: func(t *testing.T, _, link, _, elsewhere string) { check(t, os.Symlink(elsewhere, link)) }},
		{name: "place missing", uid: testUser, place: -1},
		{name: "his place", uid: testUser, place: testUser, carries: true},
		{name: "the system's link", carries: true},
		{name: "the system's link, nothing there", place: -1, carries: true, prepare: func(t *testing.T, home, _, _, _ string) { check(t, os.RemoveAll(home)) }},
		{name: "the system's link to a service's folder", place: 33, carries: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				root := t.TempDir()
				home, place, elsewhere := filepath.Join(root, "home"), filepath.Join(root, "place"), filepath.Join(root, "elsewhere")
				link := filepath.Join(home, "a")
				for name, uid := range map[string]int{home: c.uid, place: c.place, elsewhere: 0} {
					if uid >= 0 {
						check(t, os.Mkdir(name, 0o755))
						check(t, os.Chown(name, uid, uid))
					}
				}
				if c.prepare != nil {
					c.prepare(t, home, link, place, elsewhere)
				}
				entries := []ownedEntry{{path: link, link: place, uid: c.uid}, {path: filepath.Join(link, "x"), content: "x", uid: c.uid}}
				if c.uid != 0 { // The backup leaves out an ordinary folder of the system.
					entries = append(entries, ownedEntry{path: home, uid: c.uid, mode: 0o755})
				} else {
					entries = append(entries, ownedEntry{path: filepath.Join(root, "private"), mode: 0o700})
				}
				for run := 1; run <= 2; run++ {
					res := recoverOwned(t, attested, order(entries)...)
					if c.refused {
						if res.Status != "partial" || res.FailedFiles != 1 || !strings.Contains(strings.Join(res.Warnings, "\n"), "the link "+link+" leads to "+place) {
							t.Fatalf("run %d: %+v", run, res)
						}
						wantLinkTo(t, link, place)
						wantNothingIn(t, place)
						continue
					}
					if res.Status != "completed" || res.FailedFiles != 0 {
						t.Fatalf("run %d: %+v", run, res)
					}
					wantFile(t, filepath.Join(link, "x"), "x")
					wantNothingIn(t, elsewhere)
					_, err := os.Lstat(filepath.Join(place, "x"))
					if noted := strings.Contains(linkNotes(res), link); c.carries != (err == nil) || c.carries == noted {
						t.Fatalf("run %d: at the place %v, notes %q", run, err, linkNotes(res))
					}
				}
			})
		})
	}
}

// Another link at the place of a recorded one, with real accounts.
func TestRecoveryLinks_AnotherLinkWithRealOwners(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("only root can give a folder to another account")
	}
	own := func(t *testing.T, name string, uid int) { check(t, os.Lchown(name, uid, uid)) }
	anotherLinkAtARecordedPlace(t, own)
	restoredLinkMovesAPlace(t, own)
}

// A folder that the account cannot open for reading gets its mode as well.
func TestRecoveryLinks_FolderWithoutReadPermission(t *testing.T) {
	name := filepath.Join(t.TempDir(), "drop")
	check(t, os.Mkdir(name, 0o300))
	t.Cleanup(func() { _ = os.Chmod(name, 0o700) })
	res := recoverOwned(t, false, ownedEntry{path: name, uid: -1, mode: 0o750})
	if info, err := os.Stat(name); err != nil || info.Mode().Perm() != 0o750 || res.Status != "completed" {
		t.Fatalf("%v %v, %+v", info, err, res)
	}
}
