package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// kindSeries is a series over s.root and one more selected item. The first
// part is promoted, and the next one compares the whole selection.
func kindSeries(t *testing.T, selected string, auto, overlap bool) *seriesServer {
	t.Helper()
	// Many healthy files, so that a single error does not make a run partial.
	s := newSeriesServer(t, 24)
	s.autoEnabled, s.overlap = auto, overlap
	s.extraRoots = []string{selected}
	return s
}

func (s *seriesServer) startKind(t *testing.T, auto bool) {
	t.Helper()
	if !auto {
		s.slice(t, 100, "", "inventory_exhausted")
		s.next.SliceKind = "reconcile"
		return
	}
	series := s.next.SeriesID
	autoTrial(t, s)
	s.pendingPart(t, "start")
	s.next.AutoSlice, s.next.SeriesID = false, series
}

// pendingPart publishes a part that leaves work for the next one.
func (s *seriesServer) pendingPart(t *testing.T, name string) (*BackupJob, *Snapshot) {
	t.Helper()
	for i := range 3 {
		settledFile(t, s.root, fmt.Sprintf("new-%s-%d", name, i), name)
	}
	j, err := s.run(t, 1, "")
	if err != nil {
		t.Fatal(err)
	}
	part := s.promote(t, j)
	if part == nil || part.CoverageKind != checkpointKind {
		t.Fatalf("part %s: %+v", name, j.SeedResult)
	}
	if !s.behindLink {
		assertRestorable(t, part)
	}
	return j, part
}

// A file and something below it cannot be restored together.
func assertRestorable(t *testing.T, s *Snapshot) {
	t.Helper()
	leaves := map[string]bool{}
	for _, f := range s.Files {
		if f.Kind != KindDir {
			leaves[journalEntryKey(f)] = true
		}
	}
	for _, f := range s.Files {
		name := journalEntryKey(f)
		if f.Kind == KindDir && leaves[name] {
			t.Errorf("%s is a file and a folder", name)
		}
		for dir := filepath.Dir(name); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
			if leaves[dir] {
				t.Errorf("%s lies below the file %s", name, dir)
			}
		}
	}
}

func kindRows(s *Snapshot) []string {
	var rows []string
	for _, f := range s.Files {
		rows = append(rows, fmt.Sprintf("%s:%s %s%s", f.Kind, journalEntryKey(f), f.Checksum, f.LinkTarget))
	}
	for _, j := range s.Junctions {
		rows = append(rows, "junction:"+junctionKey(j)+" "+j.Target)
	}
	slices.Sort(rows)
	return rows
}

// settleKind closes the series and compares it with the ordinary backup
// that follows. That backup has nothing left to upload.
func (s *seriesServer) settleKind(t *testing.T, mode string) {
	t.Helper()
	j, err := s.run(t, 100, mode)
	if err != nil {
		t.Fatal(err)
	}
	closed := s.promote(t, j)
	if closed == nil || closed.CoverageKind != selectionComplete {
		t.Fatalf("closing %+v", j.SeedResult)
	}
	if j.Status != jobStatusCompleted || j.ErrorCount != 0 || j.Warning != "" && !strings.HasPrefix(j.Warning, "1"+linkedRootNote) || j.SeedResult.UnknownSubtrees != 0 {
		t.Errorf("status %s errors %d unknown %d warning %q", j.Status, j.ErrorCount, j.SeedResult.UnknownSubtrees, j.Warning)
	}
	assertRestorable(t, closed)
	o, err := s.run(t, 100, "ordinary")
	ordinary := autoManifest(t, s, o, err)
	if j.Warning != o.Warning {
		t.Errorf("closing backup says %q, ordinary backup %q", j.Warning, o.Warning)
	}
	if got, want := kindRows(closed), kindRows(ordinary); !slices.Equal(got, want) {
		t.Errorf("closing backup\n%s\nordinary backup\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func eachSeries(t *testing.T, run func(*testing.T, bool)) {
	for _, auto := range []bool{false, true} {
		t.Run(map[bool]string{false: "first backup", true: "later backup"}[auto], func(t *testing.T) { run(t, auto) })
	}
}

func mustKind(t *testing.T, errs ...error) {
	t.Helper()
	if err := errors.Join(errs...); err != nil {
		t.Fatal(err)
	}
}

// newFolder puts a settled file into a folder that need not exist yet.
func newFolder(t *testing.T, dir, name, content string) string {
	t.Helper()
	mustKind(t, os.MkdirAll(dir, 0755))
	return settledFile(t, dir, name, content)
}

func linkKind(t *testing.T, target, name string) {
	t.Helper()
	if err := os.Symlink(target, name); err != nil {
		t.Skipf("cannot create link: %v", err)
	}
}

// A selected file was never a mounted volume. Whatever takes its place
// belongs into the series, and the old file does not.
func TestSeedRootFileReplaced(t *testing.T) {
	replace := map[string]func(*testing.T, string){
		"folder": func(t *testing.T, name string) {
			newFolder(t, filepath.Join(name, "sub"), "deep", "deep")
			for i := range 3 {
				settledFile(t, name, fmt.Sprintf("important-%d", i), "content")
			}
		},
		"private folder": func(t *testing.T, name string) {
			mustKind(t, os.Mkdir(name, 0700))
			settledFile(t, name, "important", "content")
		},
		"empty folder": func(t *testing.T, name string) { mustKind(t, os.Mkdir(name, 0755)) },
		"link to file": func(t *testing.T, name string) {
			linkKind(t, settledFile(t, t.TempDir(), "target", "through the link"), name)
		},
		"link to folder": func(t *testing.T, name string) {
			target := t.TempDir()
			settledFile(t, target, "inner", "not followed")
			linkKind(t, target, name)
		},
	}
	eachSeries(t, func(t *testing.T, auto bool) {
		for kind, change := range replace {
			for _, when := range []string{"first part", "middle part", "closing part"} {
				if kind != "folder" && when != "middle part" {
					continue
				}
				t.Run(kind+"/"+when, func(t *testing.T) {
					name := settledFile(t, t.TempDir(), "selected", "one file")
					s := kindSeries(t, name, auto, false)
					s.startKind(t, auto)
					for _, part := range []string{"first part", "middle part"} {
						if part == when {
							mustKind(t, os.Remove(name))
							change(t, name)
						}
						if j, cp := s.pendingPart(t, part[:5]); j.ErrorCount != 0 || (when == "first part" || when == part) && slices.Contains(autoNames(cp), ":"+name) && !strings.HasPrefix(kind, "link") {
							t.Errorf("%s: %d errors %q, files %q", part, j.ErrorCount, j.Warning, autoNames(cp))
						}
					}
					if when == "closing part" {
						mustKind(t, os.Remove(name))
						change(t, name)
					}
					s.settleKind(t, "")
				})
			}
		}
	})
}

// While a first backup still works through its frozen file list, the
// change waits for the comparison.
func TestSeedRootFileReplacedDuringSeed(t *testing.T) {
	name := settledFile(t, t.TempDir(), "selected", "one file")
	for _, seeded := range []int32{1, 25} {
		s := kindSeries(t, name, false, false)
		s.slice(t, seeded, "", "")
		mustKind(t, os.Remove(name))
		newFolder(t, name, "important", "content")
		s.slice(t, 100, "", "inventory_exhausted")
		s.next.SliceKind = "reconcile"
		s.settleKind(t, "")
		mustKind(t, os.RemoveAll(name))
		settledFile(t, filepath.Dir(name), "selected", "one file")
	}
}

// The link stands where the selected link was.
func TestSeedRootLinkReplaced(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, kind := range []string{"file", "folder"} {
			t.Run(kind, func(t *testing.T) {
				name := filepath.Join(t.TempDir(), "selected")
				linkKind(t, settledFile(t, t.TempDir(), "target", "old target"), name)
				s := kindSeries(t, name, auto, false)
				s.startKind(t, auto)
				mustKind(t, os.Remove(name))
				if kind == "file" {
					settledFile(t, filepath.Dir(name), "selected", "a file of its own")
				} else {
					newFolder(t, name, "important", "content")
				}
				s.settleKind(t, "")
			})
		}
	})
}

// A selected link can lead to a volume that is not available. The backup
// keeps the last copy of the file behind it and says so.
func TestSeedRootLinkVolumeGone(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		volume, name := t.TempDir(), filepath.Join(t.TempDir(), "selected")
		linkKind(t, settledFile(t, volume, "data", "on the volume"), name)
		s := kindSeries(t, name, auto, false)
		s.startKind(t, auto)
		mustKind(t, os.RemoveAll(volume))
		check := func(j *BackupJob, m *Snapshot) {
			t.Helper()
			if entryFor(t, m, name).Size != 13 || j.ErrorCount != 1 || j.SeedResult.UnknownSubtrees != 1 {
				t.Errorf("errors %d unknown %d files %q", j.ErrorCount, j.SeedResult.UnknownSubtrees, autoNames(m))
			}
		}
		check(s.pendingPart(t, "part"))
		j, err := s.run(t, 100, "")
		mustKind(t, err)
		closed := s.promote(t, j)
		if closed == nil || closed.CoverageKind != selectionComplete {
			t.Fatalf("closing %+v", j.SeedResult)
		}
		check(j, closed)
	})
}

// The item is also part of another selected folder.
func TestSeedRootFileReplacedNested(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, kind := range []string{"folder", "empty folder"} {
			t.Run(kind, func(t *testing.T) {
				s := kindSeries(t, "", auto, true)
				name := settledFile(t, s.root, "selected", "one file")
				s.extraRoots = []string{name}
				s.startKind(t, auto)
				mustKind(t, os.Remove(name), os.Mkdir(name, 0755))
				if kind == "folder" {
					settledFile(t, name, "important", "content")
				}
				s.pendingPart(t, "part")
				s.settleKind(t, "")
			})
		}
	})
}

// A run that is stopped after the change, during its scan or its uploads.
func TestSeedRootFileReplacedInterrupted(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, mode := range []string{"window during scan", "killed", "lost result", "fresh helper"} {
			test := func(t *testing.T) {
				name := settledFile(t, t.TempDir(), "selected", "one file")
				s := kindSeries(t, name, auto, false)
				s.startKind(t, auto)
				mustKind(t, os.Remove(name))
				for i := range 3 {
					newFolder(t, name, fmt.Sprintf("important-%d", i), "content")
				}
				again := ""
				switch mode {
				case "window during scan":
					prev := rawWinAttrsFor
					end := time.Now().Add(time.Hour)
					s.next.WindowClosesAt = &end
					scanned := false
					rawWinAttrsFor = func(info os.FileInfo) uint32 {
						if info.Name() == "important-1" && !scanned {
							scanned = true
							time.Sleep(time.Until(end) + time.Second)
						}
						return prev(info)
					}
					j, err := s.run(t, 100, "")
					rawWinAttrsFor = prev
					mustKind(t, err)
					part := s.promote(t, j)
					if !scanned || part == nil || part.CoverageKind != checkpointKind || part.Coverage.InventoryComplete || entryFor(t, part, name).Size != 8 {
						t.Fatalf("scan reached the folder %t: %+v", scanned, j.SeedResult)
					}
					assertRestorable(t, part)
				case "killed":
					if _, err := s.run(t, 100, "object"); err == nil {
						t.Fatal("not interrupted")
					}
					again = "resume"
				case "lost result":
					if _, err := s.run(t, 100, "manifest"); err == nil {
						t.Fatal("not interrupted")
					}
					again = "adopt"
				case "fresh helper":
					s.stage = privateStreamStage(t, t.TempDir())
				}
				s.settleKind(t, again)
			}
			if mode == "window during scan" {
				real := test
				test = func(t *testing.T) { synctest.Test(t, real) }
			}
			t.Run(mode, test)
		}
	})
}

// A selected folder can be a volume that is not mounted. A file or link in
// its place keeps the old content, and the closing backup says so.
func TestSeedRootFolderReplaced(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, mode := range []string{"file", "link", "nested", "nested, fresh helper", "lost result", "fresh helper"} {
			t.Run(mode, func(t *testing.T) {
				nested := strings.HasPrefix(mode, "nested")
				s := kindSeries(t, "", auto, nested)
				name := filepath.Join(t.TempDir(), "selected")
				if nested {
					// The only entry of its parent, which must not count as empty.
					name = filepath.Join(s.root, "parent", "selected")
				}
				s.extraRoots = []string{name}
				child := createTempFileIn(t, name, "child", "data")
				s.startKind(t, auto)
				mustKind(t, os.RemoveAll(name))
				if mode == "link" {
					linkKind(t, t.TempDir(), name)
				} else {
					settledFile(t, filepath.Dir(name), "selected", "one file")
				}
				if strings.HasSuffix(mode, "fresh helper") {
					s.stage = privateStreamStage(t, t.TempDir())
				}
				check := func(j *BackupJob, m *Snapshot, status string) {
					t.Helper()
					assertRestorable(t, m)
					if entryFor(t, m, child).Size != 4 || slices.Contains(autoNames(m), ":"+name) {
						t.Errorf("files %q", autoNames(m))
					}
					if j.Status != status || j.ErrorCount != 1 || j.SeedResult.UnknownSubtrees != 1 || strings.Count(j.Warning, name+" is no longer a folder") != 1 {
						t.Errorf("status %s errors %d unknown %d warning %q", j.Status, j.ErrorCount, j.SeedResult.UnknownSubtrees, j.Warning)
					}
				}
				j, part := s.pendingPart(t, "part")
				check(j, part, jobStatusCompleted)
				again := ""
				if mode == "lost result" {
					if _, err := s.run(t, 100, "manifest"); err == nil {
						t.Fatal("not interrupted")
					}
					again = "adopt"
				}
				j, err := s.run(t, 100, again)
				mustKind(t, err)
				closed := s.promote(t, j)
				if closed == nil || closed.CoverageKind != selectionComplete {
					t.Fatalf("closing %+v", j.SeedResult)
				}
				check(j, closed, jobStatusPartial)
				// The next ordinary backup takes the source as it is.
				j, err = s.run(t, 100, "ordinary")
				next := autoManifest(t, s, j, err)
				names := autoNames(next)
				if slices.Contains(names, ":"+child) || !slices.Contains(names, ":"+name) && !slices.Contains(names, "symlink:"+name) || j.Status != jobStatusCompleted || j.ErrorCount != 0 {
					t.Errorf("ordinary backup %s %q", j.Status, names)
				}
			})
		}
	})
}

// More errors than the bounded sample holds must not hide the reason.
func TestSeedRootFolderReplacedWarning(t *testing.T) {
	s := kindSeries(t, t.TempDir(), false, false)
	name := s.extraRoots[0]
	settledFile(t, name, "child", "data")
	for range maxUploadFailureDetails {
		s.extraRoots = append([]string{t.TempDir()}, s.extraRoots...)
	}
	s.startKind(t, false)
	for _, other := range s.extraRoots {
		mustKind(t, os.RemoveAll(other))
	}
	settledFile(t, filepath.Dir(name), filepath.Base(name), "one file")
	j, err := s.run(t, 100, "")
	mustKind(t, err)
	if j.Status != jobStatusPartial || strings.Count(j.Warning, name+" is no longer a folder") != 1 {
		t.Errorf("status %s warning %q", j.Status, j.Warning)
	}
}

// Nothing of the folder is in the previous part, or nothing that is still
// selected. The new item then takes its place like any other.
func TestSeedRootFolderReplacedNothingKept(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, mode := range []string{"empty", "nested", "excluded", "link", "fresh helper"} {
			t.Run(mode, func(t *testing.T) {
				s := kindSeries(t, t.TempDir(), auto, mode == "nested")
				if mode == "nested" {
					// The folder around it holds an entry for the empty one.
					s.extraRoots[0] = filepath.Join(s.root, "selected")
					mustKind(t, os.Mkdir(s.extraRoots[0], 0755))
				}
				name := s.extraRoots[0]
				if mode == "excluded" {
					settledFile(t, name, "cache.tmp", "noise")
				}
				s.startKind(t, auto)
				if mode == "excluded" {
					s.excludes, s.next.FilterFingerprint = []string{"*.tmp"}, "cache"
				}
				if mode == "fresh helper" {
					s.stage = privateStreamStage(t, t.TempDir())
				}
				mustKind(t, os.RemoveAll(name))
				if mode == "link" {
					linkKind(t, settledFile(t, t.TempDir(), "target", "through the link"), name)
				} else {
					settledFile(t, filepath.Dir(name), filepath.Base(name), "one file")
				}
				if j, _ := s.pendingPart(t, "part"); j.ErrorCount != 0 {
					t.Errorf("part: %d errors %q", j.ErrorCount, j.Warning)
				}
				s.settleKind(t, "")
			})
		}
	})
}

// A folder above the selected item becomes a file, which another selected
// folder holds. That file cannot be restored beside protected content.
func TestSeedRootFolderAboveReplaced(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, item := range []string{"folder", "folder, outer selected", "empty folder", "file"} {
			for _, first := range []string{"holds the folder", "holds the file", "holds the file, fresh helper"} {
				uploaded := first != "holds the folder"
				if uploaded && !auto {
					continue
				}
				t.Run(item+"/first part "+first, func(t *testing.T) {
					s := kindSeries(t, "", auto, true)
					outer := filepath.Join(s.root, "outer")
					inner := filepath.Join(outer, "inner")
					s.extraRoots = []string{inner}
					kept := ""
					switch item {
					case "folder":
						kept = newFolder(t, inner, "child", "data")
					case "folder, outer selected":
						kept = newFolder(t, inner, "child", "data")
						s.extraRoots = []string{outer, inner}
					case "empty folder":
						mustKind(t, os.MkdirAll(inner, 0755))
					case "file":
						newFolder(t, outer, "inner", "data")
					}
					settledFile(t, outer, "other", "beside the selected item")
					replace := func() {
						mustKind(t, os.RemoveAll(outer))
						settledFile(t, s.root, "outer", "one file")
					}
					if uploaded {
						// The first part compares like an ordinary backup and
						// already holds the file, beside the content that is kept.
						series := s.next.SeriesID
						autoTrial(t, s)
						replace()
						settledFile(t, s.root, "z", "waits for the next part")
						settledFile(t, s.root, "zz", "waits for the next part")
						j, err := s.run(t, int32(len(s.extraRoots)), "")
						mustKind(t, err)
						part := s.promote(t, j)
						if part == nil || part.CoverageKind != checkpointKind || entryFor(t, part, outer).Size != 8 || kept != "" && entryFor(t, part, kept).Size != 4 {
							t.Fatalf("first part %+v", j.SeedResult)
						}
						s.next.AutoSlice, s.next.SeriesID = false, series
						if strings.HasSuffix(first, "fresh helper") {
							s.stage = privateStreamStage(t, t.TempDir())
						}
					} else {
						s.startKind(t, auto)
						replace()
					}
					s.pendingPart(t, "part")
					j, err := s.run(t, 100, "")
					mustKind(t, err)
					closed := s.promote(t, j)
					if closed == nil || closed.CoverageKind != selectionComplete {
						t.Fatalf("closing %+v", j.SeedResult)
					}
					assertRestorable(t, closed)
					names := autoNames(closed)
					if kept == "" {
						if j.Status != jobStatusCompleted || j.ErrorCount != 1 || !slices.Contains(names, ":"+outer) || slices.Contains(names, ":"+inner) || slices.Contains(names, "dir:"+inner) {
							t.Errorf("status %s errors %d files %q", j.Status, j.ErrorCount, names)
						}
					} else if j.Status != jobStatusPartial || slices.Contains(names, ":"+outer) || !slices.Contains(names, ":"+kept) || !strings.Contains(j.Warning, inner+" is no longer a folder") {
						t.Errorf("status %s warning %q files %q", j.Status, j.Warning, names)
					}
					j, err = s.run(t, 100, "ordinary")
					names = autoNames(autoManifest(t, s, j, err))
					if !slices.Contains(names, ":"+outer) || slices.Contains(names, ":"+kept) {
						t.Errorf("ordinary backup %q", names)
					}
				})
			}
		}
	})
}

// Outside every other selected folder nothing stands against the old copy of
// a selected file that cannot be found.
func TestSeedRootFileBelowReplacedFolder(t *testing.T) {
	for _, mode := range []string{"", "excluded", "fresh helper"} {
		excluded := mode == "excluded"
		s := kindSeries(t, "", false, false)
		outer := filepath.Join(t.TempDir(), "outer")
		if excluded {
			outer = filepath.Join(s.root, "outer")
			s.overlap = true
		}
		file := newFolder(t, outer, "selected", "data")
		s.extraRoots = []string{file}
		s.startKind(t, false)
		mustKind(t, os.RemoveAll(outer))
		settledFile(t, filepath.Dir(outer), "outer", "one file")
		if excluded {
			s.excludes, s.next.FilterFingerprint = []string{"outer"}, "outer"
		}
		if mode == "fresh helper" {
			s.stage = privateStreamStage(t, t.TempDir())
		}
		j, err := s.run(t, 100, "")
		if closed := autoManifest(t, s, j, err); j.ErrorCount != 1 || entryFor(t, closed, file).Size != 4 || slices.Contains(autoNames(closed), ":"+outer) {
			t.Errorf("%s: errors %d files %q", mode, j.ErrorCount, autoNames(closed))
		}
	}
}

// The folder of a selected file becomes a file. The old copy stays unless
// the walk of another selected folder takes that file.
func TestSeedRootFileBelowFileNotTaken(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, mode := range []string{"taken", "behind a link", "behind a selected link", "excluded there", "folder on the way excluded", "left out for a folder"} {
			t.Run(mode, func(t *testing.T) {
				s := kindSeries(t, "", auto, true)
				volume := t.TempDir()
				folder := filepath.Join(volume, "sub", "deep", "outer")
				newFolder(t, folder, "selected", "data")
				outer, others := folder, []string{volume}
				switch mode {
				case "behind a link":
					// The other folder holds the link, but nothing behind it.
					link := filepath.Join(s.root, "link")
					linkKind(t, volume, link)
					outer, others = filepath.Join(link, "sub", "deep", "outer"), nil
				case "behind a selected link":
					link := filepath.Join(t.TempDir(), "link")
					linkKind(t, volume, link)
					outer, others = filepath.Join(link, "sub", "deep", "outer"), []string{link}
				case "excluded there":
					// Only the folder whose walk stops at the link lacks the exclusion.
					link := filepath.Join(s.root, "link")
					linkKind(t, volume, link)
					outer, others = filepath.Join(link, "sub", "deep", "outer"), []string{filepath.Join(link, "sub")}
				case "folder on the way excluded":
					newFolder(t, filepath.Join(volume, "keep"), "other", "data")
				case "left out for a folder":
					others = append(others, filepath.Join(folder, "inner"))
					newFolder(t, others[1], "child", "data")
				}
				s.behindLink = outer != folder
				file := filepath.Join(outer, "selected")
				s.extraRoots = append(others, file)
				s.startKind(t, auto)
				mustKind(t, os.RemoveAll(folder))
				settledFile(t, filepath.Dir(folder), "outer", "one file")
				switch mode {
				case "excluded there":
					s.excludes, s.next.FilterFingerprint = []string{"deep/outer"}, "outer"
				case "folder on the way excluded":
					s.excludes, s.next.FilterFingerprint = []string{"sub"}, "sub"
				}
				taken := mode == "taken"
				s.pendingPart(t, "part")
				j, err := s.run(t, 100, "")
				mustKind(t, err)
				closed := s.promote(t, j)
				if closed == nil || closed.CoverageKind != selectionComplete {
					t.Fatalf("closing %+v", j.SeedResult)
				}
				if !s.behindLink {
					assertRestorable(t, closed)
				}
				names := autoNames(closed)
				if slices.Contains(names, ":"+outer) != taken || slices.Contains(names, ":"+file) == taken || j.ErrorCount == 0 {
					t.Errorf("errors %d files %q", j.ErrorCount, names)
				}
			})
		}
	})
}

// A link above the selected folder can lead to a volume that is not
// available. An ordinary backup holds the link and the content behind it.
func TestSeedRootBehindLink(t *testing.T) {
	s := kindSeries(t, "", false, true)
	target := t.TempDir()
	newFolder(t, filepath.Join(target, "inner"), "child", "data")
	link := filepath.Join(s.root, "outer")
	linkKind(t, target, link)
	s.extraRoots = []string{filepath.Join(link, "inner")}
	s.startKind(t, false)
	mustKind(t, os.RemoveAll(target))
	j, err := s.run(t, 100, "")
	names := autoNames(autoManifest(t, s, j, err))
	if j.ErrorCount != 1 || !slices.Contains(names, "symlink:"+link) || !slices.Contains(names, ":"+filepath.Join(link, "inner", "child")) {
		t.Errorf("errors %d files %q", j.ErrorCount, names)
	}
}

// The folder can come back during the scan. Its walk then counts.
func TestSeedRootFolderReturnsDuringScan(t *testing.T) {
	s := kindSeries(t, "", true, true)
	outer := filepath.Join(s.root, "outer")
	child := newFolder(t, filepath.Join(outer, "inner"), "child", "data")
	other := settledFile(t, outer, "other", "beside")
	s.extraRoots = []string{outer, filepath.Join(outer, "inner")}
	// The series knows the outer item as a file.
	mustKind(t, os.Rename(outer, outer+"-away"))
	settledFile(t, s.root, "outer", "one file")
	s.startKind(t, true)
	mustKind(t, os.Remove(outer), os.Rename(outer+"-away", outer))
	s.pendingPart(t, "part")
	j, err := s.run(t, 100, "")
	mustKind(t, err)
	if part := s.promote(t, j); part == nil || entryFor(t, part, child).Size != 4 {
		t.Fatalf("closing %+v", j.SeedResult)
	}
	mustKind(t, os.Rename(outer, outer+"-away"))
	settledFile(t, s.root, "outer", "one file")
	settledFile(t, s.root, "f000", "changed")
	prev := rawWinAttrsFor
	defer func() { rawWinAttrsFor = prev }()
	back := false
	rawWinAttrsFor = func(info os.FileInfo) uint32 {
		// The first selected folder is walked before the outer item's turn.
		if info.Name() == "f000" && !back {
			back = true
			mustKind(t, os.Remove(outer), os.Rename(outer+"-away", outer))
		}
		return prev(info)
	}
	j, err = s.run(t, 100, "")
	if m := autoManifest(t, s, j, err); !back || entryFor(t, m, child).Size != 4 || entryFor(t, m, other).Size != 6 {
		t.Errorf("files %q", autoNames(m))
	}
}

// The selection can be typed in another case than on disk. Where case
// matters, a file that only looks alike is backed up as usual.
func TestSeedRootFolderReplacedOtherCase(t *testing.T) {
	s := kindSeries(t, "", false, true)
	disk, typed := filepath.Join(s.root, "selected"), filepath.Join(s.root, "SELECTED")
	child := newFolder(t, disk, "child", "data")
	sameCase := false
	if _, err := os.Stat(typed); err != nil {
		sameCase = true
		typed = disk
	}
	s.extraRoots = []string{typed}
	s.startKind(t, false)
	mustKind(t, os.RemoveAll(disk))
	settledFile(t, s.root, "selected", "one file")
	if sameCase {
		settledFile(t, s.root, "SELECTED", "another file")
	}
	j, err := s.run(t, 100, "")
	names := autoNames(autoManifest(t, s, j, err))
	if j.Status != jobStatusPartial || !slices.Contains(names, ":"+child) || slices.Contains(names, ":"+disk) || slices.Contains(names, ":"+filepath.Join(s.root, "SELECTED")) != sameCase {
		t.Errorf("status %s files %q", j.Status, names)
	}
}

// The folder may be the same under another spelling. The closing backup
// keeps what it did not find and is not reported as a success.
func TestSeedUnansweredFolderClosing(t *testing.T) {
	if selectionVolume == nil {
		selectionVolume = filepath.VolumeName
		t.Cleanup(func() { selectionVolume = nil })
	}
	for _, mode := range []string{"", "adopt"} {
		t.Run("mode="+mode, func(t *testing.T) {
			dir := t.TempDir()
			name, old := filepath.Join(dir, "Data"), filepath.Join(dir, "DATA")
			gone := newFolder(t, name, "gone", "data")
			settledFile(t, name, "same", "same")
			s := kindSeries(t, name, true, false)
			series := s.next.SeriesID
			autoTrial(t, s)
			// The previous backup has the folder in another spelling. Its
			// identity stays: other platforms relate paths by exact case.
			var base Snapshot
			mustKind(t, json.Unmarshal(s.store.files[s.att.ManifestKey], &base), os.Remove(gone))
			for i, f := range base.Files {
				base.Files[i].SourcePath = strings.Replace(f.SourcePath, name, old, 1)
			}
			storeManifest(t, s.store, &base)
			s.att = attestationOfStored(t, s.store, s.base)
			s.next.BaseManifestSHA256 = &s.att.ManifestSHA256
			s.nameStat = func(string) (os.FileInfo, error) { return nil, os.ErrDeadlineExceeded }
			gone = strings.Replace(gone, name, old, 1)
			check := func(j *BackupJob, m *Snapshot, status string) {
				t.Helper()
				if j.Status != status || j.ErrorCount != 0 || entryFor(t, m, gone).Size != 4 || strings.Count(j.Warning, keptSpellingWarning) != 1 {
					t.Errorf("status %s errors %d warning %q files %q", j.Status, j.ErrorCount, j.Warning, autoNames(m))
				}
			}
			j, part := s.pendingPart(t, "start")
			check(j, part, jobStatusCompleted)
			s.next.AutoSlice, s.next.SeriesID = false, series
			if mode == "adopt" {
				if _, err := s.run(t, 100, "manifest"); err == nil {
					t.Fatal("not interrupted")
				}
			}
			j, err := s.run(t, 100, mode)
			mustKind(t, err)
			closed := s.promote(t, j)
			if closed == nil || closed.CoverageKind != selectionComplete {
				t.Fatalf("closing %+v", j.SeedResult)
			}
			check(j, closed, jobStatusPartial)
			j, err = s.run(t, 100, "ordinary")
			if names := autoNames(autoManifest(t, s, j, err)); j.Status != jobStatusCompleted || slices.Contains(names, ":"+gone) {
				t.Errorf("ordinary backup %s %q", j.Status, names)
			}
		})
	}
}

// Selected folders can overlap. A part that ends early holds an entry only
// for the outer one. A helper without its local state must still see from it
// what the inner one was.
func TestSeedRootHeldForOuterFolder(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, mode := range []string{"folder, above it a file", "folder is a file", "file, above it a file", "file is a link"} {
			for _, early := range []bool{true, false} {
				t.Run(fmt.Sprintf("%s/early=%t", mode, early), func(t *testing.T) {
					s := kindSeries(t, "", auto, true)
					outer := filepath.Join(s.root, "a")
					inner := filepath.Join(outer, "inner")
					s.extraRoots = []string{inner}
					folder := strings.HasPrefix(mode, "folder")
					old := inner
					if folder {
						old = filepath.Join(inner, "child")
					}
					add := func() { newFolder(t, filepath.Dir(old), filepath.Base(old), "") }
					var part *Snapshot
					if auto {
						series := s.next.SeriesID
						autoTrial(t, s)
						add()
						part = s.slice(t, 1, "", "objects")
						s.next.AutoSlice, s.next.SeriesID = false, series
					} else {
						add()
						s.slice(t, 1, "", "objects")
						part = s.slice(t, 100, "", "inventory_exhausted")
						s.next.SliceKind = "reconcile"
					}
					held := 0
					for _, f := range part.Files {
						if journalEntryKey(f) == old {
							held++
							if f.SeedRoot != "path_0" {
								t.Errorf("held for %s", f.SeedRoot)
							}
						}
					}
					if held != 1 {
						t.Fatalf("held %d times", held)
					}
					leaf := inner
					if strings.HasSuffix(mode, "above it a file") {
						leaf = outer
					}
					mustKind(t, os.RemoveAll(leaf))
					if mode == "file is a link" {
						linkKind(t, settledFile(t, t.TempDir(), "target", "through the link"), leaf)
					} else {
						settledFile(t, filepath.Dir(leaf), filepath.Base(leaf), "one file")
					}
					s.stage = privateStreamStage(t, t.TempDir())
					if early {
						s.pendingPart(t, "part")
					}
					j, err := s.run(t, 100, "")
					mustKind(t, err)
					closed := s.promote(t, j)
					if closed == nil || closed.CoverageKind != selectionComplete {
						t.Fatalf("closing %+v", j.SeedResult)
					}
					names := autoNames(closed)
					if folder {
						assertRestorable(t, closed)
						if j.Status != jobStatusPartial || !slices.Contains(names, ":"+old) || slices.Contains(names, ":"+leaf) || strings.Count(j.Warning, inner+" is no longer a folder") != 1 {
							t.Errorf("status %s warning %q files %q", j.Status, j.Warning, names)
						}
						return
					}
					o, err := s.run(t, 100, "ordinary")
					if got, want := kindRows(closed), kindRows(autoManifest(t, s, o, err)); !slices.Equal(got, want) {
						t.Errorf("closing backup\n%s\nordinary backup\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
					}
				})
			}
		}
	})
}

// The inner of two selected folders is empty, or holds only what its own
// exclusions leave out. The part has its file for the outer folder only.
func TestSeedRootHeldForOuterFolderEmpty(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, excluded := range []bool{false, true} {
			t.Run(fmt.Sprintf("excluded=%t", excluded), func(t *testing.T) {
				s := kindSeries(t, "", auto, true)
				inner := filepath.Join(s.root, "a", "inner")
				s.extraRoots = []string{inner}
				if excluded {
					s.excludes = []string{"/child"}
				}
				child := filepath.Join(inner, "child")
				if auto {
					series := s.next.SeriesID
					autoTrial(t, s)
					newFolder(t, inner, "child", "")
					settledFile(t, s.root, "later", "waits for the next part")
					s.slice(t, 1, "", "objects")
					s.next.AutoSlice, s.next.SeriesID = false, series
				} else {
					newFolder(t, inner, "child", "")
					s.slice(t, 1, "", "objects")
					s.slice(t, 100, "", "inventory_exhausted")
					s.next.SliceKind = "reconcile"
				}
				if excluded {
					s.settleKind(t, "")
					return
				}
				mustKind(t, os.Remove(child))
				j, err := s.run(t, 100, "")
				if closed := autoManifest(t, s, j, err); j.ErrorCount != 1 || !slices.Contains(autoNames(closed), ":"+child) {
					t.Errorf("errors %d files %q", j.ErrorCount, autoNames(closed))
				}
			})
		}
	})
}

// The outer of two selected folders cannot be compared and keeps its old
// content. What the walk of the inner one finds still counts there, so the
// backup never holds a file and something below it.
func TestSeedRootInsideKeptFolder(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		for _, gap := range []string{"not listed", "link"} {
			for _, mode := range []string{"file is a folder", "folder is a file", "selected file is a folder"} {
				t.Run(gap+"/"+mode, func(t *testing.T) {
					s := kindSeries(t, "", auto, true)
					outer := filepath.Join(t.TempDir(), "outer")
					other := newFolder(t, outer, "other", "kept")
					inner := filepath.Join(outer, "inner")
					item := filepath.Join(inner, "item")
					child := filepath.Join(item, "child")
					before, after := item, child
					if mode == "folder is a file" {
						before, after = child, item
					}
					newFolder(t, filepath.Dir(before), filepath.Base(before), "old")
					twin := newFolder(t, inner, "item-2", "twin")
					gone := settledFile(t, inner, "gone", "gone")
					s.extraRoots = []string{outer, inner}
					if mode == "selected file is a folder" {
						s.extraRoots[1] = item
					}
					s.startKind(t, auto)
					mustKind(t, os.RemoveAll(item), os.Remove(gone))
					newFolder(t, filepath.Dir(after), filepath.Base(after), "current")
					if gap == "link" {
						moved := filepath.Join(t.TempDir(), "moved")
						mustKind(t, os.Rename(outer, moved))
						linkKind(t, moved, outer)
					} else {
						mustKind(t, os.Chmod(outer, 0300))
						t.Cleanup(func() { _ = os.Chmod(outer, 0755) })
						denyListing(t, outer)
						if _, err := os.ReadDir(outer); err == nil {
							t.Skip("requires unprivileged listing")
						}
					}
					s.pendingPart(t, "part")
					j, err := s.run(t, 100, "")
					mustKind(t, err)
					closed := s.promote(t, j)
					if closed == nil || closed.CoverageKind != selectionComplete {
						t.Fatalf("closing %+v", j.SeedResult)
					}
					assertRestorable(t, closed)
					names := autoNames(closed)
					if j.ErrorCount != 1 || entryFor(t, closed, after).Size != 7 || slices.Contains(names, ":"+before) {
						t.Errorf("errors %d files %q", j.ErrorCount, names)
					}
					// Everything else of the outer folder stays, as far as it is known.
					for _, name := range []string{other, twin, gone} {
						if !slices.Contains(names, ":"+name) {
							t.Errorf("lost %s", name)
						}
					}
				})
			}
		}
	})
}

// The folder has an entry of its own beside its files, which a helper without
// local state must not take for a file.
func TestSeedRootFolderEntryIsNoFile(t *testing.T) {
	s := kindSeries(t, "", false, true)
	name := filepath.Join(t.TempDir(), "outer", "inner")
	child := newFolder(t, name, "child", "old")
	mustKind(t, os.Chmod(name, 0700))
	s.extraRoots = []string{filepath.Dir(name), name}
	s.startKind(t, false)
	mustKind(t, os.RemoveAll(name))
	settledFile(t, filepath.Dir(name), "inner", "one file")
	s.stage = privateStreamStage(t, t.TempDir())
	j, err := s.run(t, 100, "")
	closed := autoManifest(t, s, j, err)
	assertRestorable(t, closed)
	if j.Status != jobStatusPartial || !slices.Contains(autoNames(closed), ":"+child) {
		t.Errorf("status %s files %q", j.Status, autoNames(closed))
	}
}

// The result names a few of the replaced folders and counts the others.
func TestSeedRootFoldersReplaced(t *testing.T) {
	s := kindSeries(t, "", false, false)
	s.extraRoots = nil
	for range 5 {
		name := filepath.Join(t.TempDir(), "selected")
		newFolder(t, name, "child", "old")
		s.extraRoots = append(s.extraRoots, name)
	}
	// Fill the sample of scan errors with others.
	for range maxUploadFailureDetails {
		s.extraRoots = append([]string{t.TempDir()}, s.extraRoots...)
	}
	s.startKind(t, false)
	for i, name := range s.extraRoots {
		mustKind(t, os.RemoveAll(name))
		if i >= maxUploadFailureDetails {
			settledFile(t, filepath.Dir(name), "selected", "one file")
		}
	}
	j, err := s.run(t, 100, "")
	mustKind(t, err)
	if j.Status != jobStatusPartial || strings.Count(j.Warning, "is no longer a folder") != 3 || !strings.Contains(j.Warning, "2 more selected folder(s)") {
		t.Errorf("status %s warning %q", j.Status, j.Warning)
	}
}
