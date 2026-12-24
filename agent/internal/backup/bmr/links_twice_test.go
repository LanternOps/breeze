package bmr

import (
	"fmt"
	"hash/maphash"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
)

func listTree(t *testing.T, root string) string {
	t.Helper()
	var out []string
	if err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		text := strings.TrimPrefix(p, root) + " " + d.Type().String()
		if d.Type()&os.ModeSymlink != 0 {
			target, err := os.Readlink(p)
			if err != nil {
				return err
			}
			text += " " + target
		} else if d.Type().IsRegular() {
			data, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			text += " " + string(data)
		}
		out = append(out, text)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return strings.Join(out, "\n")
}

// The backup holds one place under two names: a link by one, the file behind
// it by the other. The file stays, whatever the order, and a warning names the
// place. A second recovery gives the same result.
func TestRecoveryLinks_ARestoredFileIsNotReplacedByALink(t *testing.T) {
	for _, way := range []string{"a recorded link", "two recorded links", "a link of the machine"} {
		for _, attested := range []bool{false, true} {
			for _, reversed := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s attested=%v reversed=%v", way, attested, reversed), func(t *testing.T) {
					root := filepath.Join(t.TempDir(), "sys")
					at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
					symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
					real, link, content := at("srv/42/conf/config"), at("home/app/current/conf/config"), at("srv/42/conf/config")
					entries := []linkFile{{path: link, link: at("srv/shared/config")}, {path: at("srv/shared/other"), content: "other"}}
					switch way {
					case "a recorded link":
						entries = append(entries, linkFile{path: at("home/app/current"), link: at("srv/42")}, linkFile{path: at("home/app/current/conf/index"), content: "index"})
					case "two recorded links":
						content = at("home/deploy/cur/conf/config")
						entries = append(entries, linkFile{path: at("home/app/current"), link: at("srv/42")}, linkFile{path: at("home/deploy/cur"), link: at("srv/42")})
					case "a link of the machine":
						link, content = real, at("cur/conf/config")
						entries[0].path = link
						if err := os.MkdirAll(at("srv/42"), 0o755); err != nil {
							t.Fatal(err)
						}
						symlinkOrSkip(t, at("srv/42"), at("cur"))
					}
					entries = append(entries, linkFile{path: content, content: "config"})
					if reversed {
						slices.Reverse(entries)
					}
					tree := ""
					for run := range 2 {
						res := recoverLinks(t, attested, nil, nil, entries...)
						if res.Status != "completed" || res.FailedFiles != 0 {
							t.Fatalf("run %d: result = %+v", run, res)
						}
						wantFile(t, real, "config")
						// The link came second and is left out, or it came first
						// and the file replaced it.
						leftOut := strings.Contains(linkNotes(res), "1 link(s) not recreated: the backup also holds the file") && strings.Contains(linkNotes(res), link)
						replaced := strings.Contains(strings.Join(res.Warnings, "\n"), content+" was a link. It is now the file")
						if leftOut == replaced || leftOut && res.FilesRestored != len(entries)-1 || replaced && res.FilesRestored != len(entries) {
							t.Fatalf("run %d: result = %+v", run, res)
						}
						if at("srv/42/conf/config") == content && !leftOut {
							t.Fatalf("the file came first, but the link is not named: %q", res.Warnings)
						}
						now := listTree(t, root)
						if run > 0 && now != tree {
							t.Fatalf("the second run changed\n%s\nto\n%s", tree, now)
						}
						tree = now
					}
				})
			}
		}
	}
}

// Two places can share a hash. Both files stay, and a place that only shares
// the hash is not taken for one of them.
func TestRecoveryLinks_RestoredPlacesWithOneHash(t *testing.T) {
	root := t.TempDir()
	r := &recoveryLinks{kept: map[uint64]string{}, keptToo: map[uint64][]string{}, seed: maphash.MakeSeed()}
	a, b, other := filepath.Join(root, "a"), filepath.Join(root, "b"), filepath.Join(root, "c")
	for _, name := range []string{a, b, other} {
		if err := os.WriteFile(name, []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
		place, ok := r.placeOf(name)
		if !ok {
			t.Fatalf("no place for %s", name)
		}
		r.kept[place], r.keptToo[place] = a, []string{b}
	}
	for name, want := range map[string]bool{a: true, b: true, other: false} {
		if _, got := r.restoredAt(name); got != want {
			t.Errorf("%s restored = %v, want %v", name, got, want)
		}
	}
}

// Many files can have names that differ only in what anySpelling leaves out.
// Each still has a place of its own, so none is compared with all others.
func TestRecoveryLinks_LikeNamesHavePlacesOfTheirOwn(t *testing.T) {
	root := t.TempDir()
	r := &recoveryLinks{kept: map[uint64]string{}, keptToo: map[uint64][]string{}, seed: maphash.MakeSeed(), linkNames: map[string]struct{}{"a": {}}}
	const n = 40
	for i := range n {
		name := filepath.Join(root, "a"+string(rune(0x300+i)))
		if anySpelling(filepath.Base(name)) != "a" {
			t.Fatalf("%q is another name", name)
		}
		if err := os.WriteFile(name, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		r.restored(manifestFile{}, name)
		if _, ok := r.restoredAt(name); !ok {
			t.Fatalf("%q is not known", name)
		}
	}
	if len(r.kept) != n || len(r.keptToo) != 0 {
		t.Fatalf("%d places for %d files, %d shared", len(r.kept), n, len(r.keptToo))
	}
}

// A path leads elsewhere once a link on it is in place.
func TestRecoveryLinks_ANewLinkChangesPlaces(t *testing.T) {
	root := t.TempDir()
	cur, folder := filepath.Join(root, "cur"), filepath.Join(root, "real")
	symlinkOrSkip(t, "x", filepath.Join(root, "probe"))
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	r := &recoveryLinks{seed: maphash.MakeSeed()}
	if place, ok := r.placeOf(filepath.Join(cur, "a")); ok {
		t.Fatalf("place %x of nothing", place)
	}
	if err := r.create(&recordedLink{dest: cur, target: "real"}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "a"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	after, ok := r.placeOf(filepath.Join(cur, "a"))
	if real, _ := r.placeOf(filepath.Join(folder, "a")); !ok || after != real {
		t.Fatalf("place %x, behind the link %x", after, real)
	}
}

// Overlapping selections record a link more than once. Each is left out, and
// the recovery is complete.
func TestRecoveryLinks_ALinkRecordedTwiceIsLeftOut(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sys")
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: at("srv/42/config"), content: "config"},
		linkFile{path: at("current"), link: at("srv/42")},
		linkFile{path: at("current/config"), link: at("shared")},
		linkFile{path: at("current/config"), link: at("shared")},
		linkFile{path: at("current/index"), content: "index"})
	if res.Status != "completed" || res.FilesRestored != 3 || res.FailedFiles != 0 || !strings.HasPrefix(linkNotes(res), "2 link(s) not recreated") {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, at("srv/42/config"), "config")
}

// Content can lead through a link without content of its own, under another
// name. The link comes first then, and the content goes through it.
func TestRecoveryLinks_ContentUnderAnotherNamePassesALink(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sys")
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: at("disk/x/b"), content: "b"},
		linkFile{path: at("d2/l0"), link: ".."},
		linkFile{path: at("d2/l0/d2/l1/y/a"), content: "a"},
		linkFile{path: at("d2/l1"), link: at("disk/x")})
	if res.Status != "completed" || res.FilesRestored != 4 {
		t.Fatalf("result = %+v", res)
	}
	wantLinkTo(t, at("d2/l1"), at("disk/x"))
	wantFile(t, at("disk/x/y/a"), "a")
}

// Not even a link that carries content removes a file of this recovery. Its
// content then fails, and that is reported.
func TestRecoveryLinks_ALinkWithContentRemovesNoRestoredFile(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sys")
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: at("srv/42/conf"), content: "a file"},
		linkFile{path: at("current"), link: at("srv/42")},
		linkFile{path: at("current/conf"), link: at("shared")},
		linkFile{path: at("current/conf/x"), content: "x"})
	if res.Status != "partial" || res.FilesRestored != 2 || res.FailedFiles != 1 {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, at("srv/42/conf"), "a file")
}

// A folder behind a link that did not exist is created and named, once per
// recovery: a volume can belong there. One that the backup brings is not.
func TestRecoveryLinks_CreatedFoldersAreNamed(t *testing.T) {
	top := t.TempDir()
	root, mount := filepath.Join(top, "sys"), filepath.Join(top, "mnt", "D")
	symlinkOrSkip(t, "x", filepath.Join(top, "probe"))
	if err := os.MkdirAll(mount, 0o755); err != nil { // The volume is not mounted.
		t.Fatal(err)
	}
	entries := []linkFile{
		{path: filepath.Join(root, "known"), link: "v1"},
		{path: filepath.Join(root, "known", "a"), content: "a"},
		{path: filepath.Join(root, "v1", "b"), content: "b"},
	}
	created := func(res *RecoveryResult) (out []string) {
		for _, w := range res.Warnings {
			if strings.Contains(w, "mount it") {
				out = append(out, w)
			}
		}
		return out
	}
	if res := recoverLinks(t, false, nil, nil, entries...); res.Status != "completed" || len(created(res)) != 0 {
		t.Fatalf("result = %+v", res)
	}
	for i := range 7 {
		link := filepath.Join(root, fmt.Sprintf("data%d", i))
		entries = append(entries, linkFile{path: link, link: filepath.Join(mount, fmt.Sprintf("d%d", i))}, linkFile{path: filepath.Join(link, "conf"), content: "c"})
	}
	res := recoverLinks(t, false, nil, nil, entries...)
	got := created(res)
	if res.Status != "completed" || len(got) != 1 || !strings.HasPrefix(got[0], "7 folder(s)") || !strings.Contains(got[0], filepath.Join(mount, "d0")) || !strings.Contains(got[0], "(+2 more)") {
		t.Fatalf("created = %q, result = %+v", got, res)
	}
	wantFile(t, filepath.Join(mount, "d6", "conf"), "c")
}

// A link that carries nothing opens its folder too, although the folder or
// another link on the way came back only after it. A link to a file stays one.
func TestRecoveryLinks_LinksWithoutContentOpenTheirFolder(t *testing.T) {
	for _, mapped := range []bool{false, true} {
		for _, reversed := range []bool{false, true} {
			t.Run(fmt.Sprintf("mapped=%v reversed=%v", mapped, reversed), func(t *testing.T) {
				source := filepath.Join(t.TempDir(), "data")
				root, targets := source, map[string]string(nil)
				if mapped {
					root = t.TempDir()
					targets = map[string]string{source: root}
				}
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				entries := []linkFile{
					{path: filepath.Join(source, "cur"), link: "v1"},
					{path: filepath.Join(source, "chain"), link: "chain2"},
					{path: filepath.Join(source, "chain2"), link: "chain3"},
					{path: filepath.Join(source, "chain3"), link: "v1"},
					{path: filepath.Join(source, "file"), link: filepath.Join("v1", "a")},
					{path: filepath.Join(source, "missing"), link: "nowhere"},
					{path: filepath.Join(source, "v1", "a"), content: "a"},
				}
				if reversed {
					slices.Reverse(entries)
				}
				for range 2 {
					res := recoverLinks(t, false, targets, nil, entries...)
					if res.Status != "completed" || res.FilesRestored != len(entries) {
						t.Fatalf("result = %+v", res)
					}
					for _, name := range []string{"cur", "chain", "chain2", "chain3"} {
						wantOpenFolder(t, filepath.Join(root, name))
					}
					if info, err := statFn(filepath.Join(root, "file")); err != nil || info.IsDir() {
						t.Fatalf("the link to a file does not open: %v", err)
					}
					wantLinkTo(t, filepath.Join(root, "chain"), "chain2")
					wantLinkTo(t, filepath.Join(root, "missing"), "nowhere")
				}
			})
		}
	}
}

// A link without content that stands and is right is not made anew.
func TestRecoveryLinks_ARightLinkWithoutContentIsNotTouched(t *testing.T) {
	root := t.TempDir()
	link := filepath.Join(root, "cur")
	folderLinkOrSkip(t, "v1", link)
	before, err := os.Lstat(link)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, before) { // Windows can read the identity only now.
		t.Fatal("the link has no identity")
	}
	res := recoverLinks(t, false, nil, nil, linkFile{path: link, link: "v1"}, linkFile{path: filepath.Join(root, "v1", "a"), content: "a"})
	if after, err := os.Lstat(link); err != nil || !os.SameFile(before, after) || res.FilesRestored != 2 {
		t.Fatalf("the link was made anew: %v, %+v", err, res)
	}
}

// The folder behind a link can be a junction, which is created last of all.
func TestRecoveryLinks_ALinkToAJunctionOpens(t *testing.T) {
	root := t.TempDir()
	symlinkOrSkip(t, "x", filepath.Join(root, "probe"))
	if os.PathSeparator != '\\' {
		t.Skip("junctions need Windows")
	}
	withRecoverHost(t, "windows")
	link, junction := filepath.Join(root, "link"), filepath.Join(root, "J")
	res := recoverLinks(t, false, nil, []backup.SnapshotJunction{{SourcePath: junction, Target: filepath.Join(root, "v1")}},
		linkFile{path: link, link: "J"}, linkFile{path: filepath.Join(root, "v1", "a"), content: "a"})
	if res.Status != "completed" || res.FilesRestored != 3 {
		t.Fatalf("result = %+v", res)
	}
	wantOpenFolder(t, link)
	wantFile(t, filepath.Join(link, "a"), "a")
}
