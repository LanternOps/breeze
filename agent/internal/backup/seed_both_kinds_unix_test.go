//go:build unix

package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
)

// bothKinds lists the files and links that stand above another entry.
func bothKinds(s *Snapshot) []string {
	leaves := map[string]bool{}
	for _, f := range s.Files {
		if f.Kind != KindDir {
			leaves[journalEntryKey(f)] = true
		}
	}
	found := map[string]bool{}
	for _, f := range s.Files {
		name := journalEntryKey(f)
		if f.Kind == KindDir && leaves[name] {
			found[name] = true
		}
		for dir := filepath.Dir(name); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
			if leaves[dir] {
				found[dir] = true
			}
		}
	}
	var names []string
	for name := range found {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

func notListed(t *testing.T, dirs ...string) {
	t.Helper()
	for _, dir := range dirs {
		mustKind(t, os.Chmod(dir, 0300))
		t.Cleanup(func() { _ = os.Chmod(dir, 0755) })
	}
	if _, err := os.ReadDir(dirs[0]); err == nil {
		t.Skip("requires unprivileged listing")
	}
}

// partWithBoth makes a part that holds what replace puts in place beside the
// old content. In a later series that takes a selected folder below it.
func (s *seriesServer) partWithBoth(t *testing.T, auto bool, item string, replace func()) {
	t.Helper()
	var part *Snapshot
	if auto {
		series := s.next.SeriesID
		autoTrial(t, s)
		replace()
		settledFile(t, s.extraRoots[0], "zz-later", "waits for the next part")
		part = s.slice(t, 1, "", "objects")
		s.next.AutoSlice, s.next.SeriesID = false, series
	} else {
		s.slice(t, 24+int32(len(s.extraRoots)), "", "")
		replace()
		s.stage = privateStreamStage(t, t.TempDir())
		part = s.slice(t, 100, "", "inventory_exhausted")
		s.next.SliceKind = "reconcile"
	}
	if got := bothKinds(part); !slices.Equal(got, []string{item}) {
		t.Fatalf("both kinds at %q, files %q", got, autoNames(part))
	}
}

// closeKinds closes the series. Whatever the backup holds twice it names.
func (s *seriesServer) closeKinds(t *testing.T, mode string, both ...string) (*BackupJob, *Snapshot) {
	t.Helper()
	var j *BackupJob
	var closed *Snapshot
	// A file that cannot be read holds the series open for a few parts.
	for range 12 {
		var err error
		j, err = s.run(t, 100, mode)
		mustKind(t, err)
		if closed = s.promote(t, j); closed == nil || closed.CoverageKind == selectionComplete {
			break
		}
	}
	if closed == nil || closed.CoverageKind != selectionComplete {
		t.Fatalf("closing %+v", j.SeedResult)
	}
	if got := bothKinds(closed); !slices.Equal(got, both) {
		t.Errorf("both kinds at %q, want %q, files %q", got, both, autoNames(closed))
	}
	named := strings.Contains(j.Warning, "kept both")
	if named != (len(both) > 0) || named && j.Status != jobStatusPartial {
		t.Errorf("status %s warning %q", j.Status, j.Warning)
	}
	for _, name := range both {
		if strings.Count(j.Warning, name+" was backed up both") != 1 {
			t.Errorf("warning %q does not name %s", j.Warning, name)
		}
	}
	return j, closed
}

func wantNames(t *testing.T, s *Snapshot, stay, gone []string) {
	t.Helper()
	names := autoNames(s)
	for _, name := range stay {
		if !slices.Contains(names, name) {
			t.Errorf("lost %s, files %q", name, names)
		}
	}
	for _, name := range gone {
		if slices.Contains(names, name) {
			t.Errorf("%s is still there, files %q", name, names)
		}
	}
}

// A part holds a file and content of the folder that had its name. The folder
// around them cannot be listed, so nothing tells which one is current.
func TestSeedBothKindsKept(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, mode := range []string{"", "adopt"} {
			for _, kind := range []string{"file", "link"} {
				t.Run(kind+"/mode="+mode, func(t *testing.T) {
					s := kindSeries(t, "", auto, true)
					outer := filepath.Join(t.TempDir(), "outer")
					item := filepath.Join(outer, "item")
					child := newFolder(t, filepath.Join(item, "sub"), "child", "old")
					twin := newFolder(t, outer, "item-2", "twin")
					s.extraRoots = []string{outer}
					if auto {
						s.extraRoots = append(s.extraRoots, filepath.Dir(child))
						if kind == "link" {
							t.Skip("a selected folder behind the link is a backup of its own")
						}
					}
					s.partWithBoth(t, auto, item, func() {
						mustKind(t, os.RemoveAll(item))
						if kind == "link" {
							linkKind(t, t.TempDir(), item)
						} else {
							settledFile(t, outer, "item", "current")
						}
					})
					notListed(t, outer)
					if mode != "" {
						if _, err := s.run(t, 100, "manifest"); err == nil {
							t.Fatal("not interrupted")
						}
					}
					_, closed := s.closeKinds(t, mode, item)
					prefix := map[string]string{"file": ":", "link": "symlink:"}[kind]
					wantNames(t, closed, []string{prefix + item, ":" + child, ":" + twin}, nil)
				})
			}
		}
	})
}

// Both versions can be restored, one at a time, as the message says: the item
// itself returns the file, and what lies inside it returns the folder.
func TestSeedBothKindsRestore(t *testing.T) {
	for _, newer := range []string{"file", "content"} {
		t.Run(newer, func(t *testing.T) {
			s := kindSeries(t, "", false, true)
			outer := filepath.Join(t.TempDir(), "outer")
			item := filepath.Join(outer, "item")
			child := filepath.Join(item, "child")
			first, second := child, item
			if newer == "content" {
				first, second = item, child
			}
			newFolder(t, filepath.Dir(first), filepath.Base(first), "old")
			s.extraRoots = []string{outer}
			s.partWithBoth(t, false, item, func() {
				mustKind(t, os.RemoveAll(item))
				newFolder(t, filepath.Dir(second), filepath.Base(second), "current")
			})
			notListed(t, outer)
			_, closed := s.closeKinds(t, "", item)
			old, current := "old", "current"
			file, content := "/outer/item="+current, "/outer/item/child="+old
			if newer == "content" {
				file, content = "/outer/item="+old, "/outer/item/child="+current
			}
			for selected, want := range map[string]string{"": file, item: file, child: content} {
				dir := t.TempDir()
				var paths []string
				if selected != "" {
					paths = []string{selected}
				}
				r, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: closed.ID, TargetPath: dir, SelectedPaths: paths, WorkRoot: t.TempDir()}, nil)
				if r == nil {
					t.Fatal(err)
				}
				var got []string
				mustKind(t, filepath.WalkDir(dir, func(name string, d fs.DirEntry, err error) error {
					if i := strings.Index(name, "/outer/"); err == nil && i > 0 && !d.IsDir() {
						data, e := os.ReadFile(name)
						got = append(got, name[i:]+"="+string(data))
						return e
					}
					return err
				}))
				whole := selected == child
				if !slices.Equal(got, []string{want}) || (r.Status == "completed") != whole || (len(r.FailedFiles) == 0) != whole {
					t.Errorf("selected %q: %s, failed %q, on disk %q, want %q", strings.TrimPrefix(selected, outer), r.Status, r.FailedFiles, got, want)
				}
			}
		})
	}
}

// The folder is there, with an entry of its own, but cannot be listed. That
// settles the old file of its name. Its old content stays.
func TestSeedBothKindsFolderSeen(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		s := kindSeries(t, "", auto, true)
		outer := filepath.Join(t.TempDir(), "outer")
		item := filepath.Join(outer, "item")
		child := newFolder(t, filepath.Join(item, "sub"), "child", "old")
		s.extraRoots = []string{outer}
		if auto {
			s.extraRoots = append(s.extraRoots, filepath.Dir(child))
		}
		s.partWithBoth(t, auto, item, func() {
			mustKind(t, os.RemoveAll(item))
			settledFile(t, outer, "item", "for a while")
		})
		mustKind(t, os.Remove(item))
		newFolder(t, filepath.Dir(child), "child", "old")
		notListed(t, item)
		_, closed := s.closeKinds(t, "")
		wantNames(t, closed, []string{"dir:" + item, ":" + child}, []string{":" + item})
	})
}

// The folder of a selected file became a file that does not get into the
// backup. Then the old copy of the selected file stays.
func TestSeedRootFileBelowUnreadableFile(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, mode := range []string{"cannot be read", "cloud file"} {
			t.Run(mode, func(t *testing.T) {
				s := kindSeries(t, "", auto, true)
				outer := filepath.Join(s.root, "outer")
				file := newFolder(t, outer, "selected", "data")
				s.extraRoots = []string{file}
				s.startKind(t, auto)
				mustKind(t, os.RemoveAll(outer))
				settledFile(t, s.root, "outer", "current")
				if mode == "cloud file" {
					prev := rawWinAttrsFor
					t.Cleanup(func() { rawWinAttrsFor = prev })
					rawWinAttrsFor = func(info os.FileInfo) uint32 {
						if info.Name() == "outer" && !info.IsDir() {
							return winAttrRecallOnDataAccess
						}
						return prev(info)
					}
				} else {
					mustKind(t, os.Chmod(outer, 0))
					if _, err := os.ReadFile(outer); err == nil {
						t.Skip("requires an unprivileged read")
					}
				}
				j, closed := s.closeKinds(t, "")
				wantNames(t, closed, []string{":" + file}, []string{":" + outer})
				if j.ErrorCount == 0 {
					t.Error("no error reported")
				}
			})
		}
	})
}

// matchJunctions runs the decision alone, with a folder around the item that
// cannot be listed, and returns the old junctions that stay.
func matchJunctions(t *testing.T, excludes []string, old []SnapshotJunction, seen ...SnapshotFile) ([]SnapshotJunction, *seedReconcile) {
	t.Helper()
	dir := testSpool(t)
	c := newSeedCheckpoint(dir, 0, []string{"/outer", "/outer/item"}, excludes)
	c.reconcile = &seedReconcile{evidence: dir.New(c.sortBudget, walkLess), emission: dir.New(c.sortBudget, walkLess)}
	t.Cleanup(func() {
		mustKind(t, c.entries.Close(), c.reconcile.evidence.Close(), c.reconcile.emission.Close(), c.reconcile.folded.Close())
	})
	for _, f := range seen {
		raw, err := json.Marshal(f)
		mustKind(t, err, c.addCheckpointRow(f, raw, 0))
	}
	mustKind(t, c.unknownPath("/outer"), c.matchProtected(t.Context(), nil, old, nil))
	kept, err := c.reconcile.unknownJunctions(t.Context(), old, true)
	mustKind(t, err)
	return kept, c.reconcile
}

// An old junction goes when something is seen below its name now.
func TestSeedBothKindsOldJunction(t *testing.T) {
	old := []SnapshotJunction{{SourcePath: "/outer/item", Target: `C:\x`}}
	if kept, _ := matchJunctions(t, nil, old); len(kept) != 1 {
		t.Errorf("nothing seen: %+v", kept)
	}
	f := SnapshotFile{SourcePath: "/outer/item/sub/file", BackupPath: "x", SeedRoot: "path_1"}
	if kept, _ := matchJunctions(t, nil, old, f); len(kept) != 0 {
		t.Errorf("content seen: %+v", kept)
	}
}

// An excluded old junction does not stay, so it is no content either.
func TestSeedBothKindsExcludedJunction(t *testing.T) {
	old := []SnapshotJunction{{SourcePath: "/outer/item", Target: `C:\x`}, {SourcePath: "/outer/item/old.tmp", Target: `C:\y`}}
	for _, excludes := range [][]string{nil, {"*.tmp"}} {
		_, r := matchJunctions(t, excludes, old)
		if want := 1 - len(excludes); r.both.count != want {
			t.Errorf("excludes %q: named %q", excludes, r.both.names)
		}
	}
}

// The file was a folder for a while and is back. The part still holds it
// under its first upload, although it is the newest thing any run saw.
func TestSeedBothKindsFileIsBack(t *testing.T) {
	s := kindSeries(t, "", false, true)
	outer := filepath.Join(t.TempDir(), "outer")
	item := filepath.Join(outer, "item")
	newFolder(t, outer, "item", "first")
	// Two selected folders hold each entry. The result names it once.
	s.extraRoots = []string{outer, filepath.Dir(outer)}
	s.slice(t, 26, "", "")
	mustKind(t, os.Rename(item, outer+"-item"))
	child := newFolder(t, item, "child", "for a while")
	s.stage = privateStreamStage(t, t.TempDir())
	s.slice(t, 100, "", "")
	mustKind(t, os.RemoveAll(item), os.Rename(outer+"-item", item))
	s.stage = privateStreamStage(t, t.TempDir())
	part := s.slice(t, 100, "", "inventory_exhausted")
	file, content := entryFor(t, part, item), entryFor(t, part, child)
	if file.BackupPath >= content.BackupPath {
		t.Fatalf("file %s content %s", file.BackupPath, content.BackupPath)
	}
	s.next.SliceKind = "reconcile"
	notListed(t, outer)
	_, closed := s.closeKinds(t, "", item)
	wantNames(t, closed, []string{":" + item, ":" + child}, nil)
}

// Content that does not stay itself is no reason to give up the file.
func TestSeedBothKindsNoContent(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, mode := range []string{"excluded", "empty folder", "folder of excluded files"} {
			t.Run(mode, func(t *testing.T) {
				s := kindSeries(t, "", auto, true)
				outer := filepath.Join(t.TempDir(), "outer")
				item := filepath.Join(outer, "item")
				sub := filepath.Join(item, "sub")
				mustKind(t, os.MkdirAll(sub, 0755))
				if mode != "empty folder" {
					settledFile(t, sub, "child.tmp", "old")
				}
				if mode != "excluded" {
					mustKind(t, os.Chmod(sub, 0700))
				}
				s.extraRoots = []string{outer}
				if auto {
					if mode == "empty folder" {
						t.Skip("its first part does not hold both")
					}
					s.extraRoots = append(s.extraRoots, sub)
				}
				s.partWithBoth(t, auto, item, func() {
					mustKind(t, os.RemoveAll(item))
					settledFile(t, outer, "item", "current")
				})
				notListed(t, outer)
				if mode != "empty folder" {
					s.excludes, s.next.FilterFingerprint = []string{"*.tmp"}, "tmp"
				}
				_, closed := s.closeKinds(t, "")
				wantNames(t, closed, []string{":" + item}, []string{"dir:" + sub, ":" + filepath.Join(sub, "child.tmp")})
			})
		}
	})
}

// The walk of the inner folder finds a file, but its new version cannot be
// read. The last version stays, the content of the former folder does not.
func TestSeedBothKindsUnreadableVersion(t *testing.T) {
	for _, held := range []bool{true, false} {
		s := kindSeries(t, "", false, true)
		outer := filepath.Join(t.TempDir(), "outer")
		inner := filepath.Join(outer, "inner")
		item := filepath.Join(inner, "item")
		child := newFolder(t, item, "child", "old")
		s.extraRoots = []string{outer, inner}
		replace := func() {
			mustKind(t, os.RemoveAll(item))
			settledFile(t, inner, "item", "version 1")
		}
		if held {
			s.partWithBoth(t, false, item, replace)
		} else {
			s.startKind(t, false)
			replace()
		}
		settledFile(t, inner, "item", "version two")
		mustKind(t, os.Chmod(item, 0))
		notListed(t, outer)
		j, closed := s.closeKinds(t, "")
		stay, gone := []string{":" + item}, []string{":" + child}
		if !held { // nothing else is left of it
			stay, gone = gone, stay
		}
		wantNames(t, closed, stay, gone)
		if j.ErrorCount == 0 || !strings.Contains(j.Warning, item) {
			t.Errorf("held=%t: errors %d warning %q", held, j.ErrorCount, j.Warning)
		}
	}
}

// Two folders around the one that can be listed keep their old content.
func TestSeedBothKindsTwoGapsAbove(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, newer := range []string{"file", "content", "link"} {
			t.Run(newer, func(t *testing.T) {
				s := kindSeries(t, "", auto, true)
				a := filepath.Join(t.TempDir(), "a")
				b := filepath.Join(a, "b")
				c := filepath.Join(b, "c")
				item := filepath.Join(c, "item")
				child := filepath.Join(item, "child")
				old, now := child, item
				if newer == "content" {
					old, now = item, child
				}
				newFolder(t, filepath.Dir(old), filepath.Base(old), "old")
				private := filepath.Join(c, "private")
				gone := newFolder(t, private, "gone", "gone")
				settledFile(t, private, "other", "other")
				mustKind(t, os.Chmod(private, 0700))
				s.extraRoots = []string{a, b, c}
				s.startKind(t, auto)
				mustKind(t, os.RemoveAll(item), os.Remove(gone))
				prefix := ":"
				if newer == "link" {
					prefix = "symlink:"
					linkKind(t, t.TempDir(), item)
				} else {
					newFolder(t, filepath.Dir(now), filepath.Base(now), "current")
				}
				notListed(t, b, a)
				_, closed := s.closeKinds(t, "")
				wantNames(t, closed, []string{prefix + now, ":" + gone}, []string{":" + old})
			})
		}
	})
}

// A listing can break off after some entries. What the walk got is certain.
func TestSeedBothKindsListingBreaksOff(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, newer := range []string{"file", "content", "content, item breaks off"} {
			t.Run(newer, func(t *testing.T) {
				s := kindSeries(t, "", auto, true)
				outer := filepath.Join(t.TempDir(), "outer")
				dir := filepath.Join(outer, "dir")
				item := filepath.Join(dir, "item")
				child := filepath.Join(item, "child")
				old, now := child, item
				if newer != "file" {
					old, now = item, child
				}
				newFolder(t, filepath.Dir(old), filepath.Base(old), "old")
				s.extraRoots = []string{outer}
				s.startKind(t, auto)
				mustKind(t, os.RemoveAll(item))
				newFolder(t, filepath.Dir(now), filepath.Base(now), "current")
				broken := dir
				if strings.HasSuffix(newer, "item breaks off") {
					broken = item
				}
				s.readDir = func(f *os.File, n int) ([]fs.DirEntry, error) {
					entries, err := f.ReadDir(n)
					if f.Name() == broken && err == nil {
						err = errors.New("the network name is no longer available")
					}
					return entries, err
				}
				j, closed := s.closeKinds(t, "")
				wantNames(t, closed, []string{":" + now}, []string{":" + old})
				if j.ErrorCount != 1 {
					t.Errorf("errors %d", j.ErrorCount)
				}
			})
		}
	})
}

// A selected folder behind a link holds files of its own. An ordinary backup
// has the link and those files, so that is nothing to report.
func TestSeedBothKindsBehindLink(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		s := kindSeries(t, "", auto, true)
		outer, target := filepath.Join(t.TempDir(), "outer"), t.TempDir()
		child := newFolder(t, filepath.Join(target, "sub"), "child", "data")
		newFolder(t, outer, "other", "data")
		link := filepath.Join(outer, "link")
		linkKind(t, target, link)
		s.behindLink = true
		s.extraRoots = []string{outer, filepath.Join(link, "sub")}
		s.startKind(t, auto)
		notListed(t, outer)
		mustKind(t, os.Remove(child))
		settledFile(t, filepath.Dir(child), "new", "new")
		j, err := s.run(t, 100, "")
		closed := autoManifest(t, s, j, err)
		sub := filepath.Join(link, "sub")
		wantNames(t, closed, []string{"symlink:" + link, ":" + filepath.Join(sub, "child"), ":" + filepath.Join(sub, "new")}, nil)
		if j.ErrorCount != 1 || strings.Contains(j.Warning, "kept both") {
			t.Errorf("errors %d warning %q", j.ErrorCount, j.Warning)
		}
	})
}

// The result names a few of the items and counts the others.
func TestSeedBothKindsSample(t *testing.T) {
	s := kindSeries(t, "", false, true)
	outer := filepath.Join(t.TempDir(), "outer")
	s.extraRoots = []string{outer, filepath.Dir(outer)} // each entry is held twice
	var items []string
	for _, name := range []string{"a", "b", "c", "d", "e"} {
		items = append(items, filepath.Join(outer, name))
		newFolder(t, items[len(items)-1], "child", "old")
	}
	s.slice(t, 34, "", "")
	for _, item := range items {
		mustKind(t, os.RemoveAll(item))
		settledFile(t, outer, filepath.Base(item), "current")
	}
	s.stage = privateStreamStage(t, t.TempDir())
	s.slice(t, 100, "", "inventory_exhausted")
	s.next.SliceKind = "reconcile"
	notListed(t, outer)
	j, err := s.run(t, 100, "")
	if got := bothKinds(autoManifest(t, s, j, err)); !slices.Equal(got, items) || strings.Count(j.Warning, "kept both") != 3 || !strings.Contains(j.Warning, "2 more name(s)") {
		t.Errorf("both kinds at %q, warning %q", got, j.Warning)
	}
}

// A junction in place of the folder is kept in a list of its own.
func TestSeedBothKindsJunction(t *testing.T) {
	s := kindSeries(t, "", false, true)
	outer := filepath.Join(t.TempDir(), "outer")
	inner := filepath.Join(outer, "inner")
	item := filepath.Join(inner, "item")
	child := newFolder(t, item, "child", "old")
	s.extraRoots = []string{outer, inner}
	s.startKind(t, false)
	mustKind(t, os.RemoveAll(item), syscall.Mkfifo(item, 0600))
	stubJunctionClassifier(t, `C:\Users\a\Music`)
	notListed(t, outer)
	_, closed := s.closeKinds(t, "")
	wantNames(t, closed, nil, []string{":" + child})
	if len(closed.Junctions) != 1 || closed.Junctions[0].SourcePath != item {
		t.Errorf("junctions %+v", closed.Junctions)
	}
}

// The previous part holds nothing of a selected folder but folders. A file in
// its place, or in place of the folder around it, then counts, unless it would
// not get into the backup.
func TestSeedRootOnlyFoldersReplaced(t *testing.T) {
	const taken, takenAbove, kept, gone = "taken", "taken above", "kept", "gone"
	for _, tc := range []struct {
		name, want string
		content    bool // the folder also holds a file
		replace    func(t *testing.T, s *seriesServer, outer, inner string) string
	}{
		{"file", taken, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			return settledFile(t, outer, "inner", "current")
		}},
		{"link", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			linkKind(t, settledFile(t, t.TempDir(), "target", "through the link"), inner)
			return inner
		}},
		{"link to a folder", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			linkKind(t, t.TempDir(), inner)
			return inner
		}},
		{"link without a target", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			linkKind(t, filepath.Join(t.TempDir(), "gone"), inner)
			return inner
		}},
		{"pipe", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner), syscall.Mkfifo(inner, 0600))
			return inner
		}},
		{"file above", takenAbove, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(outer))
			return settledFile(t, s.root, "outer", "current")
		}},
		{"file that cannot be read", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			settledFile(t, outer, "inner", "current")
			mustKind(t, os.Chmod(inner, 0))
			if _, err := os.ReadFile(inner); err == nil {
				t.Skip("requires an unprivileged read")
			}
			return inner
		}},
		{"cloud file", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			prev := rawWinAttrsFor
			t.Cleanup(func() { rawWinAttrsFor = prev })
			rawWinAttrsFor = func(info os.FileInfo) uint32 {
				if info.Name() == "inner" && !info.IsDir() {
					return winAttrRecallOnDataAccess
				}
				return prev(info)
			}
			return settledFile(t, outer, "inner", "current")
		}},
		{"file above that is excluded", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(outer))
			s.excludes, s.next.FilterFingerprint = []string{"/outer"}, "outer"
			return settledFile(t, s.root, "outer", "current")
		}},
		{"file above another folder with content", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(outer))
			return settledFile(t, s.root, "outer", "current")
		}},
		{"folder with content", kept, true, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			return settledFile(t, outer, "inner", "current")
		}},
		{"folder with a link only", kept, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			return settledFile(t, outer, "inner", "current")
		}},
		{"nothing", gone, false, func(t *testing.T, s *seriesServer, outer, inner string) string {
			mustKind(t, os.RemoveAll(inner))
			return inner
		}},
	} {
		for _, fresh := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/fresh=%t", tc.name, fresh), func(t *testing.T) {
				eachSeries(t, func(t *testing.T, auto bool) {
					s := kindSeries(t, "", auto, true)
					outer := filepath.Join(s.root, "outer")
					inner := filepath.Join(outer, "inner")
					empty, private := filepath.Join(inner, "empty"), filepath.Join(inner, "private")
					mustKind(t, os.MkdirAll(empty, 0755), os.Mkdir(private, 0700), os.Mkdir(filepath.Join(private, "sub"), 0755))
					settledFile(t, outer, "other", "beside")
					s.extraRoots = []string{inner}
					stay := []string{"dir:" + empty, "dir:" + private}
					if tc.content {
						stay = append(stay, ":"+newFolder(t, private, "child", "old"))
					}
					if tc.name == "folder with a link only" {
						link := filepath.Join(private, "link")
						linkKind(t, t.TempDir(), link)
						stay = append(stay, "symlink:"+link)
					}
					if tc.name == "file above another folder with content" {
						full := filepath.Join(outer, "full")
						stay = append(stay, ":"+newFolder(t, full, "child", "old"))
						s.extraRoots = append(s.extraRoots, full)
					}
					s.startKind(t, auto)
					leaf := tc.replace(t, s, outer, inner)
					if fresh {
						s.stage = privateStreamStage(t, t.TempDir())
					}
					s.pendingPart(t, "part")
					if tc.want == taken {
						s.settleKind(t, "")
						return
					}
					j, closed := s.closeKinds(t, "")
					assertRestorable(t, closed)
					message := strings.Contains(j.Warning, inner+" is no longer a folder")
					switch tc.want {
					case takenAbove:
						wantNames(t, closed, []string{":" + leaf}, stay)
						if message || j.Status != jobStatusCompleted || j.ErrorCount != 1 {
							t.Errorf("status %s errors %d warning %q", j.Status, j.ErrorCount, j.Warning)
						}
					case kept:
						wantNames(t, closed, stay, []string{":" + leaf})
						if !message || j.Status != jobStatusPartial {
							t.Errorf("status %s warning %q", j.Status, j.Warning)
						}
					case gone:
						wantNames(t, closed, stay, nil)
						if message || j.ErrorCount != 1 || j.SeedResult.UnknownSubtrees != 1 {
							t.Errorf("errors %d unknown %d warning %q", j.ErrorCount, j.SeedResult.UnknownSubtrees, j.Warning)
						}
					}
				})
			})
		}
	}
}
