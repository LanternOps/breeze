package bmr

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A link of the machine can lead two files of the backup to one place. Only
// one can be there, and a warning names both. The same file recorded under two
// names is no such case.
func TestRecoveryLinks_TwoFilesAtOnePlace(t *testing.T) {
	for _, names := range [][2]string{{"data/f", "cur/f"}, {"cur/f", "also/f"}, {"data/s/f", "cur/s/f"}} {
		for _, same := range []bool{false, true} {
			for _, reversed := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s same=%v reversed=%v", names[1], same, reversed), func(t *testing.T) {
					root := t.TempDir()
					at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
					check(t, os.Mkdir(at("data"), 0o755))
					folderLinkOrSkip(t, at("data"), at("cur"))
					folderLinkOrSkip(t, at("data"), at("also"))
					entries := []linkFile{{path: at(names[0]), content: "one"}, {path: at(names[1]), content: "two"}, {path: at("data/alone"), content: "x"}, {path: at("cur/lonely"), content: "x"}, {path: at("l"), link: "x"}}
					if same {
						entries[1].content = "one"
					}
					if reversed {
						slices.Reverse(entries)
					}
					res := recoverLinks(t, false, nil, nil, entries...)
					if res.Status != "completed" || res.FilesRestored != len(entries) {
						t.Fatalf("%+v", res)
					}
					said := strings.Join(res.Warnings, "\n")
					for i, name := range names {
						if strings.Contains(said, at(name)) == same {
							t.Fatalf("file %d: %q", i, said)
						}
					}
					if strings.Contains(said, "alone") || strings.Contains(said, "lonely") {
						t.Fatalf("%q", said)
					}
				})
			}
		}
	}
}

// No path of the two files leads to their place any more. There is nothing to
// name then, and no warning.
func TestSharedPlaces_NoWarningWithoutAName(t *testing.T) {
	root := t.TempDir()
	at := func(p string) string { return filepath.Join(root, p) }
	check(t, os.Mkdir(at("data"), 0o755))
	check(t, os.Mkdir(at("new"), 0o755))
	files := []manifestFile{{SourcePath: at("one/f"), Checksum: "1"}, {SourcePath: at("two/f"), Checksum: "2"}}
	s := newSharedPlaces(nil)
	for i, name := range []string{"one", "two"} {
		folderLinkOrSkip(t, at("data"), at(name))
		s.restored(&files[i], files[i].SourcePath)
	}
	if notes := s.notes(files, nil); len(notes) != 1 || !strings.Contains(notes[0], at("one/f")) {
		t.Fatalf("%q", notes)
	}
	for _, name := range []string{"one", "two"} {
		check(t, os.Remove(at(name)))
		folderLinkOrSkip(t, at("new"), at(name))
	}
	s.lastParent = "" // Look again.
	if notes := s.notes(files, nil); len(notes) != 0 {
		t.Fatalf("%q", notes)
	}
}

// The backup records two links that belong at one place of this machine. The
// one that files went through stays, and the other one is named.
func TestRecoveryLinks_ALinkWithFilesBehindItIsNotReplaced(t *testing.T) {
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		for _, late := range []bool{false, true} {
			root := t.TempDir()
			at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
			symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
			m := ownersOnMachine(t)
			for _, name := range []string{"data", "data2", "one", "two"} {
				m.folder(t, at(name), systemOwner)
			}
			m.link(t, at("data"), at("cur"), systemOwner)
			m.link(t, at("data2"), at("name"), systemOwner)
			uid := 0
			if late {
				uid = testUser
			}
			for run := 1; run <= 2; run++ {
				res := recoverOwned(t, attested, order([]ownedEntry{
					{path: root, mode: 0o755},
					{path: at("data"), mode: 0o755},
					{path: at("data/a"), link: at("one")},
					{path: at("data/a/f"), content: "f", uid: -1},
					{path: at("name"), link: at("data")}, // The next one gets to data/a only now.
					{path: at("name/a"), link: at("two"), uid: uid},
				})...)
				wantLinkTo(t, at("data/a"), at("one"))
				wantFile(t, at("data/a/f"), "f")
				if said := strings.Join(res.Warnings, "\n"); res.Status != "completed" || !strings.Contains(said, at("name/a")) {
					t.Fatalf("late %v, run %d: %+v", late, run, res)
				}
			}
		}
	})
}
