package bmr

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// folderNotes returns the notes about folders that links lead to: those that
// were empty, and those that were created.
func folderNotes(res *RecoveryResult) (empty, created []string) {
	for _, w := range res.Warnings {
		if strings.Contains(w, "that links lead to were empty") {
			empty = append(empty, w)
		}
		if strings.Contains(w, "did not exist and were created") {
			created = append(created, w)
		}
	}
	return empty, created
}

// wantEmptyNote checks that the recovery names exactly these folders as empty
// before it, each once, and none as created.
func wantEmptyNote(t *testing.T, res *RecoveryResult, folders ...string) {
	t.Helper()
	empty, created := folderNotes(res)
	if res.Status != "completed" || len(created) != 0 {
		t.Fatalf("result = %+v", res)
	}
	if len(folders) == 0 {
		if len(empty) != 0 {
			t.Fatalf("notes = %q, want none", empty)
		}
		return
	}
	if len(empty) != 1 || !strings.HasPrefix(empty[0], fmt.Sprintf("%d folder(s)", len(folders))) || !strings.Contains(empty[0], "mount the volume") {
		t.Fatalf("notes = %q, want one about %q", empty, folders)
	}
	for _, folder := range folders {
		folder = real(t, folder)
		if strings.Count(empty[0]+";", folder+";")+strings.Count(empty[0], folder+". ") != 1 {
			t.Fatalf("note %q does not name %s once", empty[0], folder)
		}
	}
}

// real is the path of an existing folder as the notes name it.
func real(t *testing.T, folder string) string {
	t.Helper()
	path, err := filepath.EvalSymlinks(folder)
	if err != nil {
		t.Fatal(err)
	}
	return longNames(path)
}

func mkdir(t *testing.T, dir string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func reversedIf(reversed bool, entries []linkFile) []linkFile {
	if reversed {
		slices.Reverse(entries)
	}
	return entries
}

// The mount folder of a volume that is not mounted is there, but empty. What
// goes into it through a link is on the wrong disk, so the recovery says so.
func TestEmptyFolders_BehindALinkAreNamed(t *testing.T) {
	forEachState(t, func(t *testing.T, prepare func(*testing.T, string, string, string), attested, reversed bool) {
		root, elsewhere := t.TempDir(), t.TempDir()
		folder, link := mkdir(t, filepath.Join(root, "mnt", "data")), filepath.Join(root, "sys", "app", "data")
		prepare(t, link, folder, elsewhere)
		res := recoverLinks(t, attested, nil, nil, reversedIf(reversed, []linkFile{
			{path: link, link: folder},
			{path: filepath.Join(link, "a"), content: "a"},
			{path: filepath.Join(link, "conf", "b"), content: "b"},
			{path: filepath.Join(root, "sys", "z"), content: "z"},
		})...)
		wantEmptyNote(t, res, folder)
		wantFile(t, filepath.Join(folder, "conf", "b"), "b")
	})
}

// The first thing behind a link can be another link or an empty folder, and
// the way to the link another recorded link.
func TestEmptyFolders_OtherWaysThroughALink(t *testing.T) {
	for _, reversed := range []bool{false, true} {
		for name, tc := range map[string]func(at func(string) string) (entries []linkFile, folders []string){
			"a link behind the link": func(at func(string) string) ([]linkFile, []string) {
				_ = os.MkdirAll(at("other/full"), 0o755)
				return []linkFile{
					{path: at("sys/a"), link: at("mnt")},
					{path: at("sys/a/b"), link: at("other")},
					{path: at("sys/a/b/x"), content: "x"},
				}, []string{at("mnt")}
			},
			"a link that carries nothing": func(at func(string) string) ([]linkFile, []string) {
				return []linkFile{
					{path: at("sys/a"), link: at("mnt")},
					{path: at("sys/a/b"), link: "nowhere"},
				}, []string{at("mnt")}
			},
			"an empty folder behind the link": func(at func(string) string) ([]linkFile, []string) {
				return []linkFile{
					{path: at("sys/a"), link: at("mnt")},
					{path: at("sys/a/dir")},
				}, []string{at("mnt")}
			},
			"another name of the link": func(at func(string) string) ([]linkFile, []string) {
				return []linkFile{
					{path: at("sys/a"), link: at("mnt")},
					{path: at("alias"), link: at("sys")},
					{path: at("alias/a/x"), content: "x"},
				}, []string{at("mnt")}
			},
			"two links to one folder": func(at func(string) string) ([]linkFile, []string) {
				return []linkFile{
					{path: at("sys/a"), link: at("mnt")},
					{path: at("sys/a/x"), content: "x"},
					{path: at("sys/b"), link: at("sys/a")},
					{path: at("sys/b/y"), content: "y"},
				}, []string{at("mnt")}
			},
			"two folders": func(at func(string) string) ([]linkFile, []string) {
				_ = os.MkdirAll(at("mnt2"), 0o755)
				return []linkFile{
					{path: at("sys/a"), link: at("mnt")},
					{path: at("sys/a/x"), content: "x"},
					{path: at("sys/b"), link: at("mnt2")},
					{path: at("sys/b/y"), content: "y"},
				}, []string{at("mnt"), at("mnt2")}
			},
		} {
			t.Run(fmt.Sprintf("%s reversed=%v", name, reversed), func(t *testing.T) {
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				mkdir(t, at("mnt"))
				mkdir(t, at("sys/keep"))
				entries, folders := tc(at)
				wantEmptyNote(t, recoverLinks(t, false, nil, nil, reversedIf(reversed, entries)...), folders...)
			})
		}
	}
}

// A long list is shortened like the other notes.
func TestEmptyFolders_ALongListIsShortened(t *testing.T) {
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	root := t.TempDir()
	var entries []linkFile
	for i := range 7 {
		folder, link := mkdir(t, filepath.Join(root, fmt.Sprintf("mnt%d", i))), filepath.Join(root, "sys", fmt.Sprintf("l%d", i))
		entries = append(entries, linkFile{path: link, link: folder}, linkFile{path: filepath.Join(link, "x"), content: "x"})
	}
	empty, _ := folderNotes(recoverLinks(t, false, nil, nil, entries...))
	if len(empty) != 1 || !strings.HasPrefix(empty[0], "7 folder(s)") || !strings.Contains(empty[0], "(+2 more)") {
		t.Fatalf("notes = %q", empty)
	}
}

// In all these cases there is nothing to say.
func TestEmptyFolders_NoNote(t *testing.T) {
	for _, reversed := range []bool{false, true} {
		for name, tc := range map[string]func(t *testing.T, mnt, link string) []linkFile{
			"the folder has content": func(t *testing.T, mnt, link string) []linkFile {
				if err := os.WriteFile(filepath.Join(mnt, "db"), []byte("db"), 0o600); err != nil {
					t.Fatal(err)
				}
				return []linkFile{{path: link, link: mnt}, {path: filepath.Join(link, "x"), content: "x"}}
			},
			"a volume is mounted there": func(t *testing.T, mnt, link string) []linkFile {
				orig, mounted := volumeRootFn, real(t, mnt)
				volumeRootFn = func(folder string) bool { return folder == mounted }
				t.Cleanup(func() { volumeRootFn = orig })
				return []linkFile{{path: link, link: mnt}, {path: filepath.Join(link, "x"), content: "x"}}
			},
			"the backup holds the folder": func(_ *testing.T, mnt, link string) []linkFile {
				return []linkFile{{path: mnt}, {path: link, link: mnt}, {path: filepath.Join(link, "x"), content: "x"}}
			},
			"nothing lies behind the link": func(_ *testing.T, mnt, link string) []linkFile {
				return []linkFile{{path: link, link: mnt}, {path: filepath.Join(filepath.Dir(link), "x"), content: "x"}}
			},
		} {
			t.Run(fmt.Sprintf("%s reversed=%v", name, reversed), func(t *testing.T) {
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				root := t.TempDir()
				mnt, link := mkdir(t, filepath.Join(root, "mnt")), filepath.Join(root, "sys", "a")
				wantEmptyNote(t, recoverLinks(t, false, nil, nil, reversedIf(reversed, tc(t, mnt, link))...))
			})
		}
	}
}

// A folder that this recovery created is not one that was empty, also if its
// own content failed. It is in the other note only if it was created for a link.
func TestEmptyFolders_ACreatedFolderIsNoEmptyOne(t *testing.T) {
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	root := t.TempDir()
	mnt, a, b := filepath.Join(root, "mnt"), filepath.Join(root, "sys", "a"), filepath.Join(root, "sys", "b")
	res := recoverLinks(t, false, nil, nil, []linkFile{
		{path: a, link: mnt}, {path: filepath.Join(a, "x"), content: "x"},
		{path: b, link: mnt}, {path: filepath.Join(b, "y"), content: "y"},
	}...)
	if empty, created := folderNotes(res); res.Status != "completed" || len(empty) != 0 || len(created) != 1 || strings.Count(created[0], string(filepath.Separator)+filepath.Base(mnt)) != 1 {
		t.Fatalf("notes = %q %q (%+v)", empty, created, res)
	}

	// The link is found under another name of its path here.
	mnt, a, b = filepath.Join(root, "mnt2"), filepath.Join(root, "sys", "a2"), filepath.Join(root, "alias")
	res = recoverLinks(t, false, nil, nil, []linkFile{
		{path: a, link: mnt}, {path: b, link: filepath.Join(root, "sys")}, {path: filepath.Join(b, "a2", "x"), content: "x"},
	}...)
	if empty, created := folderNotes(res); res.Status != "completed" || len(empty) != 0 || len(created) != 1 || strings.Count(created[0], string(filepath.Separator)+filepath.Base(mnt)) != 1 {
		t.Fatalf("notes = %q %q (%+v)", empty, created, res)
	}

	// A user's link that gave way is a folder now, and another link leads there.
	m := ownersOnMachine(t)
	m.folder(t, filepath.Join(root, "other", "full"), systemOwner)
	a, b = filepath.Join(root, "home"), filepath.Join(root, "sys", "home")
	for _, first := range []int{0, 1} {
		content := []ownedEntry{{path: filepath.Join(a, "y"), content: "y", uid: -1}, {path: filepath.Join(b, "x"), content: "x", uid: -1}}
		res = recoverOwned(t, false, ownedEntry{path: a, link: filepath.Join(root, "other"), uid: testUser, way: users()}, ownedEntry{path: b, link: a, way: users()}, content[first], content[1-first])
		if empty, created := folderNotes(res); res.Status != "completed" || !strings.Contains(linkNotes(res), a) || len(empty) != 0 || len(created) != 0 {
			t.Fatalf("notes = %q %q (%+v)", empty, created, res)
		}
		check(t, os.RemoveAll(a))
	}

	mnt, a = filepath.Join(root, "new", "mnt"), filepath.Join(root, "sys", "c")
	fails := func(p providers.BackupProvider) providers.BackupProvider {
		return watchedProvider{p, func(local string) error {
			if filepath.Dir(local) == mnt && filepath.Base(local) == "bad" {
				return errors.New("no such object")
			}
			return nil
		}}
	}
	res = recoverLinksFrom(t, false, nil, nil, fails, []linkFile{
		{path: filepath.Join(mnt, "bad"), content: "bad"},
		{path: a, link: mnt}, {path: filepath.Join(a, "x"), content: "x"},
	}...)
	if empty, created := folderNotes(res); res.FailedFiles != 1 || len(empty) != 0 || len(created) != 0 {
		t.Fatalf("notes = %q %q (%+v)", empty, created, res)
	}
}

// Content that failed is not in the folder, so nothing is said about it.
func TestEmptyFolders_ContentThatFailed(t *testing.T) {
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	root := t.TempDir()
	mnt, link := mkdir(t, filepath.Join(root, "mnt")), filepath.Join(root, "sys", "a")
	fails := func(p providers.BackupProvider) providers.BackupProvider {
		return watchedProvider{p, func(local string) error {
			if filepath.Base(local) == "bad" {
				return errors.New("no such object")
			}
			return nil
		}}
	}
	res := recoverLinksFrom(t, false, nil, nil, fails,
		linkFile{path: link, link: mnt}, linkFile{path: filepath.Join(link, "bad"), content: "bad"}, linkFile{path: filepath.Join(root, "z"), content: "z"})
	if empty, created := folderNotes(res); res.FailedFiles != 1 || len(empty) != 0 || len(created) != 0 {
		t.Fatalf("notes = %q %q (%+v)", empty, created, res)
	}
}

// Content through one link failed, but its folder was made. What comes through
// another link finds the folder no longer empty: the first link tells how it was.
func TestEmptyFolders_TheFirstLinkTells(t *testing.T) {
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	root := t.TempDir()
	mnt, a, b := mkdir(t, filepath.Join(root, "mnt")), filepath.Join(root, "sys", "a"), filepath.Join(root, "sys", "b")
	fails := func(p providers.BackupProvider) providers.BackupProvider {
		return watchedProvider{p, func(local string) error {
			if filepath.Base(local) == "bad" {
				return errors.New("no such object")
			}
			return nil
		}}
	}
	res := recoverLinksFrom(t, false, nil, nil, fails,
		linkFile{path: a, link: mnt}, linkFile{path: b, link: mnt},
		linkFile{path: filepath.Join(a, "conf", "bad"), content: "bad"}, linkFile{path: filepath.Join(b, "y"), content: "y"})
	if empty, created := folderNotes(res); res.FailedFiles != 1 || len(created) != 0 || len(empty) != 1 || !strings.Contains(empty[0], real(t, mnt)+". ") {
		t.Fatalf("notes = %q %q (%+v)", empty, created, res)
	}
}

// Every folder is read once per link, not once per file.
func TestEmptyFolders_ReadOncePerLink(t *testing.T) {
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	root := t.TempDir()
	mnt, link := mkdir(t, filepath.Join(root, "mnt")), filepath.Join(root, "sys", "a")
	reads := 0
	orig := emptyFolderFn
	emptyFolderFn = func(folder string) bool {
		reads++
		return orig(folder)
	}
	t.Cleanup(func() { emptyFolderFn = orig })
	entries := []linkFile{{path: link, link: mnt}}
	for i := range 20 {
		entries = append(entries, linkFile{path: filepath.Join(link, fmt.Sprintf("d%d", i), "x"), content: "x"})
	}
	wantEmptyNote(t, recoverLinks(t, false, nil, nil, entries...), mnt)
	if reads != 1 {
		t.Fatalf("read %d times", reads)
	}
}

// Not only the files go through a link: so do the links that come back behind
// it, and the folders that make room for them.
func TestEmptyFolders_LinksAndFoldersBehindALink(t *testing.T) {
	const mnt = "mnt"
	system := func(path, target string) ownedEntry { return ownedEntry{path: path, link: target, way: users()} }
	for name, entriesAt := range map[string]func(at func(string) string) []ownedEntry{
		"a link that carries": func(at func(string) string) []ownedEntry {
			return []ownedEntry{
				system(at("sys/a"), at(mnt)),
				system(at("sys/a/b"), at("other")),
				{path: at("sys/a/b/x"), content: "x", uid: -1},
			}
		},
		"a link that another one leads through": func(at func(string) string) []ownedEntry {
			return []ownedEntry{
				system(at("sys/a"), at(mnt)),
				system(at("sys/a/d/l"), at("other")),
				system(at("sys/c"), at("mnt/d/l/sub")),
				{path: at("sys/c/x"), content: "x", uid: -1},
			}
		},
		"the folder of a late link": func(at func(string) string) []ownedEntry {
			return []ownedEntry{
				system(at("alias"), at(mnt)),
				system(at("alias2"), at("alias")),
				{path: at("alias/u/late"), link: at("other"), uid: testUser, way: users()},
				{path: at("alias2/u/late/x"), content: "x", uid: -1},
			}
		},
		"a late link that becomes a folder": func(at func(string) string) []ownedEntry {
			return []ownedEntry{
				system(at("alias"), at(mnt)),
				{path: at("mnt/late"), link: at("other"), uid: testUser, way: users()},
				{path: at("alias/late/x"), content: "x", uid: -1},
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				m := ownersOnMachine(t)
				for _, dir := range []string{"sys", mnt, "other/sub/full"} {
					m.folder(t, at(dir), systemOwner)
				}
				res := recoverOwned(t, attested, order(append(entriesAt(at), ownedEntry{path: root, mode: 0o755}))...)
				wantEmptyNote(t, res, at(mnt))
			})
		})
	}
}

// wantCreatedNote checks that the recovery names exactly this folder as created
// for a link, once, and none as empty before. "" stands for no folder.
func wantCreatedNote(t *testing.T, res *RecoveryResult, folder string) {
	t.Helper()
	empty, created := folderNotes(res)
	if len(empty) != 0 {
		t.Fatalf("notes = %q, want none about an empty folder", empty)
	}
	if folder == "" {
		if len(created) != 0 {
			t.Fatalf("notes = %q, want none", created)
		}
		return
	}
	if len(created) != 1 || !strings.HasPrefix(created[0], "1 folder(s)") || !strings.Contains(created[0], string(filepath.Separator)+filepath.Base(folder)+". ") {
		t.Fatalf("notes = %q, want one about %s", created, folder)
	}
}

// The backup of a whole machine has an entry for a folder whose content is
// excluded. That one is a mount folder more often than others, and its entry
// restores nothing.
func TestEmptyFolders_AnExcludedFolder(t *testing.T) {
	for _, stands := range []bool{true, false} {
		for _, c := range []struct {
			name                  string
			placeholder, ordinary bool // the entries of the folder
			named                 bool
		}{{"excluded", true, false, true}, {"restored", false, true, false}, {"both", true, true, false}} {
			t.Run(fmt.Sprintf("%s stands=%v", c.name, stands), func(t *testing.T) {
				inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
					symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
					root := t.TempDir()
					ownersOnMachine(t)
					data, link := filepath.Join(root, "data"), filepath.Join(root, "srv", "data")
					if stands {
						mkdir(t, data)
					}
					entries := []ownedEntry{
						{path: root, mode: 0o755},
						{path: link, link: data, way: users()},
						{path: filepath.Join(link, "files", "x"), content: "x", uid: -1},
					}
					if c.placeholder {
						entries = append(entries, ownedEntry{path: data, mode: 0o755, placeholder: true})
					}
					if c.ordinary {
						entries = append(entries, ownedEntry{path: data, mode: 0o755})
					}
					res := recoverOwned(t, attested, order(entries)...)
					wantFile(t, filepath.Join(data, "files", "x"), "x")
					switch {
					case !c.named:
						wantEmptyNote(t, res)
					case stands:
						wantEmptyNote(t, res, data)
					default:
						wantCreatedNote(t, res, data)
					}
				})
			})
		}
	}
}

// A link stands already, but its folder is missing. The folder of a link that
// comes late is made first, and it is the same one. It was created for the
// links, so the other note names it, if something went through.
func TestEmptyFolders_TheFolderOfALateLinkIsMissing(t *testing.T) {
	for _, c := range []struct {
		name    string
		entries func(at func(string) string) []ownedEntry
		fails   bool // all content does
		named   bool
	}{
		{"content", func(at func(string) string) []ownedEntry {
			return []ownedEntry{{path: at("sys/a/x"), content: "x", uid: -1}}
		}, false, true},
		{"content through another link", func(at func(string) string) []ownedEntry {
			return []ownedEntry{{path: at("sys/b"), link: at("mnt"), way: users()}, {path: at("sys/b/y"), content: "y", uid: -1}}
		}, false, true},
		// The late link gives way to this one, and it fails.
		{"nothing", func(at func(string) string) []ownedEntry {
			return []ownedEntry{{path: at("alias"), link: at("sys"), way: users()}, {path: at("alias/a/late/z"), content: "z", uid: -1}}
		}, true, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				root := t.TempDir()
				at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
				m := ownersOnMachine(t)
				m.folder(t, at("other/full"), systemOwner)
				m.link(t, at("mnt"), at("sys/a"), systemOwner)
				around := func(p providers.BackupProvider) providers.BackupProvider {
					return watchedProvider{p, func(local string) error {
						if c.fails && strings.Contains(local, root) {
							return errors.New("no answer")
						}
						return nil
					}}
				}
				res, err := recoverOwnedFrom(t, attested, around, order(append(c.entries(at),
					ownedEntry{path: root, mode: 0o755},
					ownedEntry{path: at("sys/a"), link: at("mnt"), way: users()},
					ownedEntry{path: at("sys/a/late"), link: at("other"), uid: testUser, way: users()}))...)
				check(t, err)
				if _, err := os.Stat(at("mnt")); err != nil || res.FailedFiles > 0 != c.fails {
					t.Fatalf("%v (%+v)", err, res)
				}
				want := ""
				if c.named {
					want = at("mnt")
				}
				wantCreatedNote(t, res, want)
			})
		})
	}
}

// Windows asks the disk for every long name, so the names of ordinary folders
// on the way are not asked for.
func TestEmptyFolders_FewQuestionsToTheDisk(t *testing.T) {
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	origNames, origStat := longNames, statFn
	t.Cleanup(func() { longNames, statFn = origNames, origStat })
	run := func(depth, folders int) (names, stats int) {
		root := t.TempDir()
		mnt, link := mkdir(t, filepath.Join(root, "mnt")), filepath.Join(root, "sys", "a")
		folder := real(t, mnt)
		entries := []linkFile{{path: link, link: mnt}, {path: filepath.Join(link, "x"), content: "x"}}
		for i := range folders {
			entries = append(entries, linkFile{path: filepath.Join(root, strings.Repeat("d"+string(filepath.Separator), depth), fmt.Sprint("f", i), "x"), content: "x"})
		}
		longNames = func(path string) string { names++; return origNames(path) }
		statFn = func(path string) (os.FileInfo, error) {
			if path == folder {
				stats++
			}
			return origStat(path)
		}
		wantEmptyNote(t, recoverLinks(t, false, nil, nil, entries...), mnt)
		longNames, statFn = origNames, origStat
		return names, stats
	}
	const folders = 40
	flat, few := run(1, folders)
	deep, _ := run(9, folders)
	_, many := run(1, 3*folders)
	if deep > flat+folders {
		t.Errorf("%d long names for flat folders, %d for deep ones", flat, deep)
	}
	if few == 0 || many != few {
		t.Errorf("the empty folder was looked at %d times for %d folders, %d times for %d", few, folders, many, 3*folders)
	}
}
