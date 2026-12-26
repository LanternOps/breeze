//go:build !windows

package bmr

import (
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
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

// backUp makes a real backup of paths.
func backUp(t *testing.T, paths, excludes []string) (*recoveryFixture, []byte) {
	t.Helper()
	return backUpFrom(t, paths, excludes, func(p providers.BackupProvider) providers.BackupProvider { return p })
}

// backUpFrom is backUp with a provider around the store.
func backUpFrom(t *testing.T, paths, excludes []string, around func(providers.BackupProvider) providers.BackupProvider) (*recoveryFixture, []byte) {
	t.Helper()
	fx := &recoveryFixture{baseDir: t.TempDir()}
	fx.provider = privateTestLocalProvider(t, fx.baseDir)
	job, err := backup.NewBackupManager(backup.BackupConfig{Provider: around(fx.provider), StagingDir: t.TempDir(), Paths: paths, Excludes: excludes}).RunBackupContext(t.Context(), nil)
	check(t, err)
	fx.snapshotID = job.Snapshot.ID
	name := filepath.Join(t.TempDir(), "manifest")
	check(t, fx.provider.Download(path.Join("snapshots", fx.snapshotID, "manifest.json"), name))
	data, err := os.ReadFile(name)
	check(t, err)
	return fx, data
}

func recoverBackup(t *testing.T, fx *recoveryFixture, data []byte) *RecoveryResult {
	t.Helper()
	withoutTheHost(t)
	res, err := RunRecoveryContext(t.Context(), RecoveryConfig{SnapshotID: fx.snapshotID, Integrity: attestedExpectation(t, fx.snapshotID, data)}, fx.provider)
	check(t, err)
	return res
}

// A link in the selected folder, or selected itself, comes back with the
// content behind it. The selected folder has no entry of its own.
func TestRecoveryLinks_ALinkAtTheTopOfTheSelection(t *testing.T) {
	for _, selected := range []string{"srv", "srv/www"} {
		for _, disk := range []string{"kept", "gone"} {
			t.Run(selected+" disk "+disk, func(t *testing.T) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, p) }
				check(t, os.MkdirAll(at("data/www/site"), 0o755))
				check(t, os.WriteFile(at("data/www/site/x"), []byte("x"), 0o644))
				check(t, os.Mkdir(at("srv"), 0o755))
				check(t, os.Symlink(at("data/www"), at("srv/www")))
				fx, data := backUp(t, []string{at(selected), at("srv/www/site")}, nil)
				check(t, os.RemoveAll(at("srv")))
				if disk == "gone" {
					check(t, os.RemoveAll(at("data")))
				}
				res := recoverBackup(t, fx, data)
				if res.Status != "completed" || linkNotes(res) != "" {
					t.Fatalf("%+v", res)
				}
				wantLinkTo(t, at("srv/www"), at("data/www"))
				wantFile(t, at("data/www/site/x"), "x")
			})
		}
	}
}

// One selection leaves out a user's folder, another one starts below it. The
// folder has no entry, and still nobody takes it for the system's.
func TestRecoveryLinks_AnExcludedFolder(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("only root can give a folder to another account")
	}
	for _, place := range []int{0, testUser} {
		t.Run(fmt.Sprintf("place of %d", place), func(t *testing.T) {
			root := t.TempDir()
			at := func(p string) string { return filepath.Join(root, p) }
			for name, uid := range map[string]int{"home": 0, "home/other": 33, "home/u": testUser, "home/u/proj": testUser, "place": place} {
				check(t, os.MkdirAll(at(name), 0o755))
				check(t, os.Chown(at(name), uid, uid))
			}
			check(t, os.WriteFile(at("place/x"), []byte("backed up"), 0o644))
			check(t, os.WriteFile(at("home/other/f"), nil, 0o644))
			check(t, os.Symlink(at("place"), at("home/u/proj/a")))
			fx, data := backUp(t, []string{at("home"), at("home/u/proj"), at("home/u/proj/a/x")}, []string{"u"})
			if strings.Contains(string(data), `"sourcePath":"`+at("home/u")+`"`) || strings.Contains(string(data), `"sourcePath":"`+at("home/u/proj")+`"`) {
				t.Fatalf("the folder has an entry: %s", data)
			}
			check(t, os.RemoveAll(at("home/u")))
			check(t, os.WriteFile(at("place/x"), []byte("of the machine"), 0o644))
			res := recoverBackup(t, fx, data)
			if res.Status != "completed" {
				t.Fatalf("%+v", res)
			}
			if place == testUser {
				wantLinkTo(t, at("home/u/proj/a"), at("place"))
				wantFile(t, at("place/x"), "backed up")
				return
			}
			wantFile(t, at("place/x"), "of the machine")
			wantFile(t, at("home/u/proj/a/x"), "backed up")
			if !strings.Contains(linkNotes(res), at("home/u/proj/a")) {
				t.Fatalf("notes %q", linkNotes(res))
			}
		})
	}
}

// Another release stands on the machine than in the backup, which holds a file
// under another name of the link. The file ends behind the recorded link, and
// the other release is not touched.
func TestRecoveryLinks_AnotherReleaseStands(t *testing.T) {
	for _, selected := range []string{"srv", "srv/app"} {
		for _, older := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s older=%v", selected, older), func(t *testing.T) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, p) }
				for _, release := range []string{"42", "43"} {
					check(t, os.MkdirAll(at("srv/app/releases/"+release), 0o755))
					check(t, os.WriteFile(at("srv/app/releases/"+release+"/conf"), []byte(release), 0o644))
				}
				check(t, os.Symlink("releases/42", at("srv/app/current")))
				check(t, os.Symlink(at("srv/app/current"), at("www")))
				fx, data := backUp(t, []string{at("www/conf"), at(selected)}, []string{"releases"})
				if !strings.Contains(string(data), `"linkTarget":"releases/42"`) || !strings.Contains(string(data), at("www/conf")) {
					t.Fatalf("not the backup this test needs: %s", data)
				}
				if older {
					data = withoutPathUsers(t, fx, data)
				}
				check(t, os.Remove(at("srv/app/current")))
				check(t, os.Symlink("releases/43", at("srv/app/current")))
				check(t, os.WriteFile(at("srv/app/releases/42/conf"), []byte("old"), 0o644))
				res := recoverBackup(t, fx, data)
				wantFile(t, at("srv/app/releases/43/conf"), "43")
				if older && res.Status != "completed" {
					return // Nobody knows whose the link is.
				}
				if res.Status != "completed" {
					t.Fatalf("%+v", res)
				}
				wantFile(t, at("srv/app/current/conf"), "42")
				wantFile(t, at("www/conf"), "42")
			})
		}
	}
}

// onFirstUpload does something as soon as the first file is stored.
type onFirstUpload struct {
	providers.BackupProvider
	once sync.Once
	do   func()
}

func (p *onFirstUpload) Upload(local, remote string) error {
	err := p.BackupProvider.Upload(local, remote)
	if strings.Contains(remote, "/files/") {
		p.once.Do(p.do)
	}
	return err
}

// A folder of the system with its link lies in the folder of a user, who puts
// another one in its place while the backup runs. His content does not go to
// where the link leads.
func TestRecoveryLinks_AnotherFolderTakesThePlaceDuringTheBackup(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("only root can give a folder to another account")
	}
	for name, selection := range map[string][]string{
		"the folder":            {"home/u/proj", "home/u/proj/a/x"},
		"home":                  {"home", "home/u/proj/a/x"},
		"home and the folder":   {"home", "home/u/proj", "home/u/proj/a/x"},
		"one more folder below": {"home", "home/u/proj/in/a/x"},
	} {
		for _, older := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s older=%v", name, older), func(t *testing.T) {
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, p) }
				folder := strings.TrimSuffix(selection[len(selection)-1], "/a/x")
				check(t, os.MkdirAll(at(folder), 0o755))
				check(t, os.Mkdir(at("place"), 0o700))
				check(t, os.Chown(at("home/u"), testUser, testUser))
				check(t, os.WriteFile(at("place/x"), []byte("of the system"), 0o600))
				check(t, os.Symlink(at("place"), at(folder+"/a")))
				for i := range 40 { // x must not be among the first uploads
					check(t, os.WriteFile(at(fmt.Sprintf("%s/0%02d", folder, i)), []byte("first"), 0o644))
				}
				var paths []string
				for _, p := range selection {
					paths = append(paths, at(p))
				}
				fx, data := backUpFrom(t, paths, nil, func(p providers.BackupProvider) providers.BackupProvider {
					return &onFirstUpload{BackupProvider: p, do: func() {
						check(t, os.Rename(at("home/u/proj"), at("home/u/away")))
						check(t, os.MkdirAll(at(folder+"/a"), 0o755))
						check(t, os.WriteFile(at(folder+"/a/x"), []byte("of the user"), 0o644))
					}}
				})
				if older {
					data = withoutPathUsers(t, fx, data)
				}
				check(t, os.RemoveAll(at("home/u")))
				res := recoverBackup(t, fx, data)
				wantFile(t, at("place/x"), "of the system")
				wantFile(t, at(folder+"/a/x"), "of the user")
				if res.Status != "completed" || !strings.Contains(linkNotes(res), at(folder+"/a")) {
					t.Fatalf("%+v", res)
				}
			})
		}
	}
}

// withoutPathUsers makes the stored snapshot one from before the field existed.
func withoutPathUsers(t *testing.T, fx *recoveryFixture, data []byte) []byte {
	t.Helper()
	var s backup.Snapshot
	check(t, json.Unmarshal(data, &s))
	for i := range s.Files {
		s.Files[i].PathUsers = nil
	}
	data, err := json.Marshal(s)
	check(t, err)
	fx.putObject(t, path.Join("snapshots", fx.snapshotID, "manifest.json"), data)
	return data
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
