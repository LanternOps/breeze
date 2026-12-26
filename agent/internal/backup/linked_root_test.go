package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/vss"
)

const linkedRootNote = " selected path(s) are only links to a folder. The files behind them were not backed up. To back up those files, also select the folder the link leads to: "

func linkTo(t *testing.T, target string, link ...string) string {
	t.Helper()
	name := filepath.Join(link...)
	mkdirs(t, filepath.Dir(name))
	if err := os.Symlink(target, name); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("symlinks need a privilege here: %v", err)
		}
		t.Fatal(err)
	}
	return name
}

// leads is how the note names a link and its place.
func leads(t *testing.T, link string) string {
	t.Helper()
	place, err := filepath.EvalSymlinks(link)
	if err != nil {
		t.Fatal(err)
	}
	return link + " (leads to " + place + ")"
}

// runSelection backs the paths up with both file passes.
func runSelection(t *testing.T, cfg BackupConfig, excludes []string, check func(*testing.T, *BackupJob, *Snapshot)) {
	t.Helper()
	for _, pass := range eachFilePass {
		t.Run(pass, func(t *testing.T) {
			t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
			t.Cleanup(setUploadRetryDelayForTest(0))
			store := newMockProvider()
			cfg.Provider, cfg.StagingDir, cfg.AgentID = store, t.TempDir(), "agent"
			job, err := NewBackupManager(cfg).RunBackupContext(t.Context(), excludes)
			if err != nil {
				t.Fatal(err)
			}
			check(t, job, storedManifest(t, store, job))
		})
	}
}

// A selected link to a folder is saved as a link. The job says so unless the
// content is in the backup another way.
func TestLinkedRootIsReported(t *testing.T) {
	for name, tc := range map[string]struct {
		// selects returns the selected paths and those the note must name.
		selects  func(t *testing.T, base string) (paths, noted []string)
		excludes []string
	}{
		"alone": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			return []string{link}, []string{link}
		}},
		"relative link": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join("..", "data", "real"), base, "app", "current")
			return []string{link}, []string{link}
		}},
		"beside another folder": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			return []string{filepath.Join(base, "data", "other"), link}, []string{link}
		}},
		"beside a folder with the same start": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			settledFile(t, mkdirs(t, filepath.Join(base, "data", "re")), "f", "x")
			return []string{link, filepath.Join(base, "data", "re")}, []string{link}
		}},
		"its folder selected": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			return []string{link, filepath.Join(base, "data", "real")}, nil
		}},
		"a folder above selected": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real", "sub"), base, "docs")
			return []string{link, filepath.Join(base, "data")}, nil
		}},
		"the folder around both selected": {selects: func(t *testing.T, base string) ([]string, []string) {
			return []string{base, linkTo(t, filepath.Join(base, "data", "real"), base, "docs")}, nil
		}},
		"a folder above selected, its folder excluded": {excludes: []string{"real/**"}, selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			return []string{link, filepath.Join(base, "data")}, []string{link}
		}},
		"a folder above selected, one between excluded": {excludes: []string{"/real"}, selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real", "sub"), base, "docs")
			return []string{link, filepath.Join(base, "data")}, []string{link}
		}},
		"its folder selected and excluded elsewhere": {excludes: []string{"real/**"}, selects: func(t *testing.T, base string) ([]string, []string) {
			// A selected folder is saved whatever pattern has its own name.
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			return []string{link, filepath.Join(base, "data", "real")}, nil
		}},
		"content selected through the link": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			return []string{link, filepath.Join(link, "sub")}, nil
		}},
		"an excluded file selected through the link": {excludes: []string{"*.txt"}, selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			return []string{link, filepath.Join(link, "inner.txt")}, []string{link}
		}},
		"a missing folder selected through the link": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			return []string{link, filepath.Join(link, "gone")}, []string{link}
		}},
		"two links to one folder": {selects: func(t *testing.T, base string) ([]string, []string) {
			one := linkTo(t, filepath.Join(base, "data", "real"), base, "one")
			two := linkTo(t, one, base, "two")
			return []string{one, two}, []string{one, two}
		}},
		"a link to a link, its folder selected": {selects: func(t *testing.T, base string) ([]string, []string) {
			one := linkTo(t, filepath.Join(base, "data", "real"), base, "one")
			return []string{linkTo(t, one, base, "two"), filepath.Join(base, "data", "real")}, nil
		}},
		"its folder selected on another way": {selects: func(t *testing.T, base string) ([]string, []string) {
			link := linkTo(t, filepath.Join(base, "data", "real"), base, "docs")
			way := linkTo(t, filepath.Join(base, "data"), base, "way")
			return []string{link, filepath.Join(way, "real")}, nil
		}},
		"a link further up": {selects: func(t *testing.T, base string) ([]string, []string) {
			return []string{filepath.Join(linkTo(t, filepath.Join(base, "data"), base, "www"), "real")}, nil
		}},
		"a link to a file": {selects: func(t *testing.T, base string) ([]string, []string) {
			return []string{linkTo(t, filepath.Join(base, "data", "real", "inner.txt"), base, "file")}, nil
		}},
		"no link": {selects: func(t *testing.T, base string) ([]string, []string) {
			linkTo(t, filepath.Join(base, "data", "other"), base, "data", "real", "within")
			return []string{filepath.Join(base, "data", "real")}, nil
		}},
	} {
		t.Run(name, func(t *testing.T) {
			base := t.TempDir()
			settledFile(t, mkdirs(t, filepath.Join(base, "data", "real", "sub")), "deep.dat", "deep")
			settledFile(t, filepath.Join(base, "data", "real"), "inner.txt", "inner")
			settledFile(t, mkdirs(t, filepath.Join(base, "data", "other")), "o.dat", "other")
			paths, noted := tc.selects(t, base)
			var want string
			if len(noted) > 0 {
				for i, link := range noted {
					noted[i] = leads(t, link)
				}
				want = fmt.Sprint(len(noted)) + linkedRootNote + strings.Join(noted, "; ")
			}
			runSelection(t, BackupConfig{Paths: paths}, tc.excludes, func(t *testing.T, job *BackupJob, _ *Snapshot) {
				if name == "a missing folder selected through the link" {
					// The error of the missing one follows the note.
					if job.ErrorCount != 1 || !strings.HasPrefix(job.Warning, want+"; ") {
						t.Errorf("%d errors, warning %q\nwant %q", job.ErrorCount, job.Warning, want)
					}
					return
				}
				if job.Warning != want || job.Status != jobStatusCompleted || job.ErrorCount != 0 {
					t.Errorf("status %s, %d errors, warning %q\nwant %q", job.Status, job.ErrorCount, job.Warning, want)
				}
			})
		})
	}
}

// Still only the link: the note changes nothing about what is saved.
func TestLinkedRootIsNotFollowed(t *testing.T) {
	base := t.TempDir()
	settledFile(t, mkdirs(t, filepath.Join(base, "real")), "f", "data")
	link := linkTo(t, filepath.Join(base, "real"), base, "docs")
	runSelection(t, BackupConfig{Paths: []string{link}}, nil, func(t *testing.T, _ *BackupJob, s *Snapshot) {
		if len(s.Files) != 1 || s.Files[0].Kind != KindSymlink || s.Files[0].SourcePath != link {
			t.Errorf("backup holds %+v", s.Files)
		}
	})
}

func TestLinkedRootsMakeOneNote(t *testing.T) {
	base := t.TempDir()
	settledFile(t, mkdirs(t, filepath.Join(base, "real")), "f", "data")
	var paths, noted []string
	for i := range 7 {
		link := linkTo(t, filepath.Join(base, "real"), base, fmt.Sprintf("link%d", i))
		paths, noted = append(paths, link), append(noted, leads(t, link))
	}
	want := "7" + linkedRootNote + strings.Join(noted[:5], "; ") + " (+2 more)"
	runSelection(t, BackupConfig{Paths: paths}, nil, func(t *testing.T, job *BackupJob, _ *Snapshot) {
		if job.Warning != want {
			t.Errorf("warning %q\nwant    %q", job.Warning, want)
		}
	})
}

// A link that leads nowhere was always an error of the job, and stays one.
func TestLinkedRootLeadsNowhere(t *testing.T) {
	base := t.TempDir()
	good := settledFile(t, base, "good", "data")
	link := linkTo(t, filepath.Join(base, "gone"), base, "docs")
	runSelection(t, BackupConfig{Paths: []string{good, link}}, nil, func(t *testing.T, job *BackupJob, _ *Snapshot) {
		if job.ErrorCount != 1 || strings.Contains(job.Warning, linkedRootNote) || !strings.Contains(job.Warning, "failed to stat backup path "+link) {
			t.Errorf("%d errors, warning %q", job.ErrorCount, job.Warning)
		}
	})
}

// macOS and Windows find a folder by its name in any case.
func TestLinkedRootFolderSelectedInAnotherCase(t *testing.T) {
	base := t.TempDir()
	settledFile(t, mkdirs(t, filepath.Join(base, "Data", "Real")), "f", "data")
	if _, err := os.Stat(filepath.Join(base, "dATA")); errors.Is(err, os.ErrNotExist) {
		t.Skip("names differ by case here")
	}
	link := linkTo(t, filepath.Join(base, "DATA", "real"), base, "docs")
	runSelection(t, BackupConfig{Paths: []string{link, filepath.Join(base, "dATA")}}, nil, func(t *testing.T, job *BackupJob, _ *Snapshot) {
		if job.Warning != "" {
			t.Errorf("warning %q", job.Warning)
		}
	})
	// The link spells the folder in another way than the disk and the pattern.
	runSelection(t, BackupConfig{Paths: []string{link, filepath.Join(base, "dATA")}}, []string{"Real"}, func(t *testing.T, job *BackupJob, _ *Snapshot) {
		if !strings.HasPrefix(job.Warning, "1"+linkedRootNote+link) {
			t.Errorf("warning %q", job.Warning)
		}
	})
}

// The walk reads a shadow copy. The note names the live paths, and compares
// with what is selected there.
func TestLinkedRootInAShadowCopy(t *testing.T) {
	skipOnWindows(t)
	for _, covered := range []bool{false, true} {
		t.Run(fmt.Sprintf("covered %t", covered), func(t *testing.T) {
			withWindowsVolumeName(t)
			t.Chdir(t.TempDir())
			shadow := t.TempDir()
			for _, volume := range []string{"C:", shadow} {
				settledFile(t, mkdirs(t, filepath.Join(volume, "Data", "real")), "f", "data")
				linkTo(t, "real", volume, "Data", "docs")
			}
			cfg := BackupConfig{Paths: []string{"C:/Data/docs"}, VSSEnabled: true,
				VSSProvider: &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{"C:": shadow}}}}
			want := "1" + linkedRootNote + "C:/Data/docs (leads to C:/Data/real)"
			if covered {
				cfg.Paths, want = append(cfg.Paths, "C:/Data/real"), ""
			}
			runSelection(t, cfg, nil, func(t *testing.T, job *BackupJob, _ *Snapshot) {
				if job.Warning != want {
					t.Errorf("warning %q\nwant    %q", job.Warning, want)
				}
			})
		})
	}
}

// Every part of a large backup is a job of its own and carries the notes of
// its own walk, the closing one too.
func TestLinkedRootInParts(t *testing.T) {
	eachSeries(t, func(t *testing.T, auto bool) {
		outside := t.TempDir()
		settledFile(t, outside, "f", "data")
		link := linkTo(t, outside, t.TempDir(), "docs")
		s := kindSeries(t, link, auto, false)
		want := "1" + linkedRootNote + leads(t, link)
		var part *BackupJob
		if auto {
			s.startKind(t, true)
			part, _ = s.pendingPart(t, "part")
		} else {
			var err error
			if part, err = s.run(t, 100, ""); err != nil || s.promote(t, part) == nil {
				t.Fatalf("part %+v, %v", part, err)
			}
			s.next.SliceKind = "reconcile"
		}
		last, err := s.run(t, 100, "")
		closed := autoManifest(t, s, last, err)
		if closed.CoverageKind != selectionComplete {
			t.Fatalf("closing %+v", last.SeedResult)
		}
		for i, job := range []*BackupJob{part, last} {
			if job.Warning != want || job.Status != jobStatusCompleted {
				t.Errorf("job %d: status %s warning %q\nwant %q", i, job.Status, job.Warning, want)
			}
		}
		if !slices.ContainsFunc(closed.Files, func(f SnapshotFile) bool { return f.Kind == KindSymlink && f.SourcePath == link }) {
			t.Errorf("the link is missing in %q", autoNames(closed))
		}
	})
}

// A look can wait for a share that does not answer, while the run holds its
// shadow copy. One look at each path is enough for all links.
func TestLinkedRootsLookOnceAtEachPath(t *testing.T) {
	base := t.TempDir()
	settledFile(t, mkdirs(t, filepath.Join(base, "real")), "f", "data")
	var paths []string
	for i := range 4 {
		paths = append(paths, linkTo(t, filepath.Join(base, "real"), base, fmt.Sprintf("link%d", i)))
	}
	share := filepath.Join(base, "no", "answer")
	paths = append(paths, share)
	looks := map[string]int{}
	stubLooks(t, func(path string) { looks[path]++ })
	runSelection(t, BackupConfig{Paths: paths}, nil, func(t *testing.T, job *BackupJob, _ *Snapshot) {
		if !strings.HasPrefix(job.Warning, "4"+linkedRootNote) || looks[share] != 1 {
			t.Errorf("warning %q", job.Warning)
		}
		for path, n := range looks {
			if n > 1 {
				t.Errorf("%d looks at %s", n, path)
			}
		}
		clear(looks)
	})
}

func TestLinkedRootsStopWithTheRun(t *testing.T) {
	base := t.TempDir()
	settledFile(t, mkdirs(t, filepath.Join(base, "real")), "f", "data")
	paths := []string{linkTo(t, "real", base, "one"), linkTo(t, "real", base, "two"), filepath.Join(base, "three"), filepath.Join(base, "four")}
	for _, pass := range eachFilePass {
		t.Run(pass, func(t *testing.T) {
			t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			looks := 0
			stubLooks(t, func(string) { looks++; cancel() })
			job, err := NewBackupManager(BackupConfig{Provider: newMockProvider(), Paths: paths, StagingDir: t.TempDir(), AgentID: "agent"}).RunBackupContext(ctx, nil)
			if !errors.Is(err, errBackupStopped) || job.Status != jobStatusStopped || looks != 1 || strings.Contains(job.Warning, linkedRootNote) {
				t.Errorf("%v, status %s, %d looks, warning %q", err, job.Status, looks, job.Warning)
			}
		})
	}
}

func stubLooks(t *testing.T, seen func(path string)) {
	t.Helper()
	t.Cleanup(func() { lookAt = os.Lstat })
	lookAt = func(path string) (os.FileInfo, error) { seen(path); return os.Lstat(path) }
}

// The walk does not enter a volume that is mounted in a folder on Windows.
// Here a link stands for the mount point: it is no folder either.
func TestLinkedRootFolderOnAMountedVolume(t *testing.T) {
	base, volume := t.TempDir(), t.TempDir()
	mkdirs(t, filepath.Join(volume, "data"))
	place := filepath.Join(linkTo(t, volume, base, "Mount"), "data")
	looks := pathLooks{t.Context(), map[string]os.FileInfo{}}
	for path, want := range map[string]bool{base: false, filepath.Join(base, "Mount"): false, place: true, volume: true} {
		if got := looks.selectedAround(place, []string{path}, nil); got != want {
			t.Errorf("%s covers the folder: %t, want %t", path, got, want)
		}
	}
}

func TestLinkedRootAtAReparsePoint(t *testing.T) {
	const volume = `\\?\Volume{0a1b2c3d-0000-0000-0000-100000000000}`
	for target, want := range map[string]bool{volume + `\`: true, volume: true, volume + `\folder`: false} {
		if got := linkedRootAt(3, skippedReparsePoint{kind: reparseKindMountPoint, target: target}); got != (linkedRoot{3, target, want}) {
			t.Errorf("%s: %+v", target, got)
		}
	}
	if got := linkedRootAt(0, skippedReparsePoint{kind: reparseKindJunction, target: `C:\Data`}); got.mountPoint {
		t.Errorf("junction: %+v", got)
	}
}

const mountedRootNote = " selected path(s) are only folders where a volume is mounted. The files on the volume were not backed up. To back up those files, select the volume by its drive letter. If it has none, assign one first: "

// Only Windows has mount points that the walk does not enter. The links here
// stand for them.
func TestMountedRootsMakeANoteOfTheirOwn(t *testing.T) {
	base, volume := t.TempDir(), t.TempDir()
	mount, link, covered := linkTo(t, volume, base, "Mount"), linkTo(t, volume, base, "docs"), linkTo(t, base, t.TempDir(), "Covered")
	selected := []string{mount, link, covered, base, mount}
	links := []linkedRoot{{index: 0, mountPoint: true}, {index: 1}, {index: 2, mountPoint: true}, {index: 4, mountPoint: true}}
	job := &BackupJob{}
	reportLinkedRoots(t.Context(), job, links, selected, nil)
	want := "1" + linkedRootNote + leads(t, link) + "; 2" + mountedRootNote + mount + "; " + mount
	if job.Warning != want || job.ErrorCount != 0 {
		t.Errorf("warning %q\nwant    %q", job.Warning, want)
	}
}

func TestDriveNote(t *testing.T) {
	defer SetVolumeNameForTest(windowsVolumeName2)()
	for place, want := range map[string]string{`D:\`: " (drive D:)", `C:\Mount`: "", `\\?\Volume{0a1b}\`: "", "": ""} {
		if got := driveNote(place); got != want {
			t.Errorf("%q: %q, want %q", place, got, want)
		}
	}
}
