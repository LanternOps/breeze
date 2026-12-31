package backup

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// What a power cut leaves of a file that was not flushed: NTFS restores the
// name and the length, but not the data.
var powerCuts = map[string]func([]byte) []byte{
	"zeroed": func(b []byte) []byte { return make([]byte, len(b)) },
	"empty":  func([]byte) []byte { return nil },
	"cut":    func(b []byte) []byte { return b[:len(b)/2] },
}

const damagedLine = `"msg":"a saved backup state file is damaged, continuing without it"`

func damageFile(t *testing.T, name, how string) {
	t.Helper()
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, powerCuts[how](data), 0600); err != nil {
		t.Fatal(err)
	}
}

// cutPower ends the running upload without any cleanup and restarts the
// computer from what was on disk at that moment.
func (s *seriesServer) cutPower(t *testing.T, limit int32) {
	t.Helper()
	if _, err := s.run(t, limit, "object"); err == nil || s.restart == nil {
		t.Fatalf("upload was not interrupted: %v", err)
	}
	s.restart()
	s.restart = nil
}

func (s *seriesServer) holdsAll(t *testing.T, snap *Snapshot) {
	t.Helper()
	held := map[string]bool{}
	for _, f := range snap.Files {
		data := s.store.files[f.BackupPath]
		if want, err := os.ReadFile(f.SourcePath); err == nil && f.Kind == "" && bytes.Equal(data, want) {
			held[f.SourcePath] = true
		}
	}
	if err := filepath.WalkDir(s.root, func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() && !held[p] {
			t.Errorf("missing from the backup: %s", p)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestSeedPowerCutOwner(t *testing.T) {
	for how := range powerCuts {
		t.Run(how, func(t *testing.T) {
			s := newSeriesServer(t, 4)
			s.cutPower(t, 4)
			marker := filepath.Join(seedStateDir(s.stage, "cfg"), "active.json")
			damageFile(t, marker, how)
			logs := captureBackupLog(t)
			s.holdsAll(t, s.slice(t, 20, "takeover", "inventory_exhausted"))
			if n := strings.Count(logs.String(), damagedLine); n != 1 || !strings.Contains(logs.String(), "active.json") {
				t.Fatalf("%d warnings: %s", n, logs)
			}
			if data, err := os.ReadFile(marker); err != nil || !strings.Contains(string(data), `"Layout":"layout"`) {
				t.Fatalf("owner not written again: %q %v", data, err)
			}
		})
	}
}

// Every record that the next run depends on is on disk before it gets its name.
func TestSeedRecordsFlushed(t *testing.T) {
	flushed := map[string]bool{}
	old := syncSeedFile
	t.Cleanup(func() { syncSeedFile = old })
	syncSeedFile = func(f *os.File) error {
		data, err := os.ReadFile(f.Name())
		if err != nil {
			return err
		}
		flushed[string(data)] = true
		return f.Sync()
	}
	s := newSeriesServer(t, 3)
	s.slice(t, 1, "", "")
	dir := seedStateDir(s.stage, "cfg")
	for _, name := range []string{"active.json", "publish-time.json", filepath.Join(inventoryDir("", s.next.LayoutFingerprint), "rate")} {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if filepath.Base(name) == "rate" && errors.Is(err, os.ErrNotExist) {
			continue // too fast to measure
		}
		if err != nil || !flushed[string(data)] {
			t.Errorf("%s was not flushed: %v", name, err)
		}
	}
}

// The counts of a stored part are gone with its record. That ends the job that
// waits for them, and the next job makes the part again.
func TestSeedPowerCutStoredPart(t *testing.T) {
	for how := range powerCuts {
		s := newSeriesServer(t, 3)
		if _, err := s.run(t, 20, "manifest"); err == nil {
			t.Fatal("result was not lost")
		}
		s.restart()
		s.restart = nil
		damageFile(t, filepath.Join(seedStateDir(s.stage, "cfg"), "publish-time.json"), how)
		if _, err := s.run(t, 20, "adopt"); err == nil || err.Error() != "missing seed checkpoint counts" {
			t.Fatal(err)
		}
		s.holdsAll(t, s.slice(t, 20, "takeover", "inventory_exhausted"))
	}
}

// The saved list cannot prove which series made it. With an unknown owner it
// must not be used: files would be missing from the backup without a word.
func TestSeedPowerCutOtherSeries(t *testing.T) {
	for how := range powerCuts {
		t.Run(how, func(t *testing.T) {
			s := newSeriesServer(t, 3)
			s.slice(t, 1, "", "")
			dir := seedStateDir(s.stage, "cfg")
			other := *s.next.SeriesID + "-next"
			s.next.SeriesID, s.next.BaseSnapshotID, s.next.BaseManifestSHA256 = &other, nil, nil
			s.next.Ordinal, s.base, s.att, s.baseCount = 1, "", nil, 0
			clear(s.promoted)
			settledFile(t, s.root, "added", "later")
			damageFile(t, filepath.Join(dir, "active.json"), how)
			s.holdsAll(t, s.slice(t, 20, "", "inventory_exhausted"))
		})
	}
}

// The damaged owner was the only note of the previous layout.
func TestSeedPowerCutOtherLayout(t *testing.T) {
	s := newSeriesServer(t, 3)
	s.slice(t, 1, "", "")
	dir := seedStateDir(s.stage, "cfg")
	old := inventoryDir(dir, s.next.LayoutFingerprint)
	damageFile(t, filepath.Join(dir, "active.json"), "zeroed")
	s.next.LayoutFingerprint = "changed"
	s.holdsAll(t, s.slice(t, 20, "", "inventory_exhausted"))
	if _, err := os.Stat(old); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the list of the previous layout stays forever", err)
	}
}

// A list that cannot be removed now must not stop the backup, and must not be
// forgotten either.
func TestSeedPowerCutBusyLayout(t *testing.T) {
	s := newSeriesServer(t, 3)
	s.slice(t, 1, "", "")
	dir := seedStateDir(s.stage, "cfg")
	old := inventoryDir(dir, s.next.LayoutFingerprint)
	damageFile(t, filepath.Join(dir, "active.json"), "zeroed")
	s.next.LayoutFingerprint = "changed"
	release, err := AcquireFileLock(filepath.Join(old, "inventory.lock"))
	if err != nil {
		t.Fatal(err)
	}
	s.slice(t, 1, "", "")
	release()
	if _, err := os.Stat(old); err != nil {
		t.Fatal("removed a list in use", err)
	}
	s.holdsAll(t, s.slice(t, 20, "", "inventory_exhausted"))
	if _, err := os.Stat(old); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the list of the previous layout stays forever", err)
	}
}

// leftover makes a series own the layout "changed" while a list of an earlier
// series still lies in the place of the first layout.
func leftover(t *testing.T) (s *seriesServer, old, first string) {
	t.Helper()
	s = newSeriesServer(t, 3)
	first = s.next.LayoutFingerprint
	s.slice(t, 1, "", "")
	old = inventoryDir(seedStateDir(s.stage, "cfg"), first)
	s.next.LayoutFingerprint = "changed"
	damageFile(t, filepath.Join(filepath.Dir(old), "active.json"), "zeroed")
	release, err := AcquireFileLock(filepath.Join(old, "inventory.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	s.slice(t, 1, "", "")
	return s, old, first
}

func TestSeedPowerCutLeftoverReused(t *testing.T) {
	s, _, first := leftover(t)
	settledFile(t, s.root, "added", "later")
	other := *s.next.SeriesID + "-next"
	s.next.SeriesID, s.next.LayoutFingerprint = &other, first
	s.holdsAll(t, s.slice(t, 20, "", "inventory_exhausted"))
}

func TestSeedPowerCutLeftoverRetired(t *testing.T) {
	s, old, _ := leftover(t)
	s.seedNow = func() time.Time { return time.Now().Add(31 * 24 * time.Hour) }
	if _, err := s.run(t, 20, "ordinary"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{old, filepath.Join(filepath.Dir(old), "active.json")} {
		if _, err := os.Stat(name); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s stays forever: %v", name, err)
		}
	}
}

// Ordinary backups remove the state of a series that nobody continues.
func TestSeedPowerCutRetention(t *testing.T) {
	for days, retire := range map[int]bool{29: false, 31: true} {
		s := newSeriesServer(t, 3)
		s.slice(t, 1, "", "")
		dir := seedStateDir(s.stage, "cfg")
		marker, list := filepath.Join(dir, "active.json"), inventoryDir(dir, s.next.LayoutFingerprint)
		damageFile(t, marker, "zeroed")
		s.seedNow = func() time.Time { return time.Now().Add(time.Duration(days) * 24 * time.Hour) }
		if _, err := s.run(t, 20, "ordinary"); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{marker, list} {
			if _, err := os.Stat(name); errors.Is(err, os.ErrNotExist) != retire {
				t.Errorf("after %d days: %s: %v", days, name, err)
			}
		}
	}
}

// Only the content decides. A file that cannot be read still ends the run.
func TestSeedStateReadError(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("cannot take the read permission away")
	}
	s := newSeriesServer(t, 3)
	s.slice(t, 1, "", "")
	marker := filepath.Join(seedStateDir(s.stage, "cfg"), "active.json")
	if err := os.Chmod(marker, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := s.run(t, 20, ""); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("expected a read error, got %v", err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatal(err)
	}
}

// A volume that is missing at the last part leaves a plain folder, perhaps with
// a file of its own. Without the recorded volumes nothing tells this from a
// deletion. The old copy must stay, and the result must say so.
func TestSeedPowerCutVolumes(t *testing.T) {
	for _, file := range []string{"directories", "directories between entries", "active.json"} {
		for how := range powerCuts {
			t.Run(file+"/"+how, func(t *testing.T) {
				s := newSeriesServer(t, 3)
				child := createTempFileIn(t, filepath.Join(s.root, "v"), "data", "keep")
				s.slice(t, 20, "", "inventory_exhausted")
				s.next.SliceKind = "reconcile"
				dir := seedStateDir(s.stage, "cfg")
				volumes := filepath.Join(inventoryDir(dir, s.next.LayoutFingerprint), "directories")
				data, err := os.ReadFile(volumes)
				if err != nil {
					t.Fatal(err)
				}
				switch file {
				case "directories":
					damageFile(t, volumes, how)
				case "directories between entries":
					// The entry of the selected folder has 33 bytes.
					if err := os.WriteFile(volumes, data[:33], 0600); err != nil {
						t.Fatal(err)
					}
				default:
					// The list is whole, and the selection was on another volume.
					data[8] ^= 1
					if err := os.WriteFile(volumes, data, 0600); err != nil {
						t.Fatal(err)
					}
					damageFile(t, filepath.Join(dir, file), how)
				}
				if err := os.Remove(child); err != nil {
					t.Fatal(err)
				}
				createTempFileIn(t, filepath.Dir(child), "stray", "local")
				job, err := s.run(t, 20, "")
				if err != nil || job.Status != jobStatusPartial {
					t.Fatalf("not reported: %+v %v", job, err)
				}
				last := s.promote(t, job)
				s.holdsAll(t, last)
				if last.CoverageKind != selectionComplete || len(last.Coverage.UnknownSubtrees) == 0 ||
					!slices.ContainsFunc(last.Files, func(f SnapshotFile) bool { return f.SourcePath == child }) {
					t.Fatalf("dropped without a word: %+v", last.Coverage)
				}
			})
		}
	}
}

// Files that were set aside are not forgotten with their list. They are tried
// again.
func TestSeedPowerCutOutstanding(t *testing.T) {
	for _, file := range []string{"active.json", "outstanding"} {
		for how := range powerCuts {
			t.Run(file+"/"+how, func(t *testing.T) {
				s := newSeriesServer(t, 3)
				s.slice(t, 1, "", "")
				dir := seedStateDir(s.stage, "cfg")
				state, err := openSeedState(dir, false)
				if err != nil {
					t.Fatal(err)
				}
				root, release, err := lockInventoryLayout(state.config, s.next.LayoutFingerprint)
				if err != nil {
					t.Fatal(err)
				}
				c, err := openSeedCrashes(root)
				if err != nil {
					t.Fatal(err)
				}
				err = errors.Join(c.record(filepath.Join(s.root, "f001"), "set_aside_after_crashes"), c.close(), root.Close())
				release()
				state.close()
				if err != nil {
					t.Fatal(err)
				}
				if file == "outstanding" {
					dir = inventoryDir(dir, s.next.LayoutFingerprint)
				}
				damageFile(t, filepath.Join(dir, file), how)
				last := s.slice(t, 20, "", "inventory_exhausted")
				s.holdsAll(t, last)
				if len(last.Coverage.Outstanding) != 0 {
					t.Fatal(last.Coverage.Outstanding)
				}
			})
		}
	}
}

// Whatever file a power cut damages, the second next run at the latest ends
// with a restore point that holds every source file.
func TestSeedPowerCutAnyFile(t *testing.T) {
	type phase struct {
		make func(*testing.T, *seriesServer)
		next string // how the server gives the first job after the restart
	}
	phases := map[string]phase{
		"first part": {func(t *testing.T, s *seriesServer) { s.cutPower(t, 6) }, "takeover"},
		"later part of the same job": {func(t *testing.T, s *seriesServer) {
			s.slice(t, 2, "", "")
			s.cutPower(t, 6)
		}, "resume"},
		"stored but not reported": {func(t *testing.T, s *seriesServer) {
			s.slice(t, 2, "", "")
			if _, err := s.run(t, 20, "manifest"); err == nil {
				t.Fatal("result was not lost")
			}
			s.restart()
			s.restart = nil
		}, "adopt"},
		"last part": {func(t *testing.T, s *seriesServer) {
			s.slice(t, 20, "", "inventory_exhausted")
			s.next.SliceKind = "reconcile"
			settledFile(t, s.root, "added", "later")
			settledFile(t, s.root, "added too", "later")
			s.cutPower(t, 20)
		}, "takeover"},
		"after an automatic part": {func(t *testing.T, s *seriesServer) {
			series := s.next.SeriesID
			autoTrial(t, s)
			settledFile(t, s.root, "added", "later")
			settledFile(t, s.root, "added too", "later")
			s.slice(t, 1, "", "")
			s.next.AutoSlice, s.next.SeriesID = false, series
		}, "takeover"},
	}
	// Scratch files have random names, so damage them together.
	const scratch = ".breeze-file-spool"
	start := func(t *testing.T, phase string) (*seriesServer, map[string][]string) {
		s := newSeriesServer(t, 4)
		for _, sub := range []string{"sub", "sub/deep"} {
			if err := os.Mkdir(filepath.Join(s.root, sub), 0700); err != nil {
				t.Fatal(err)
			}
			settledFile(t, filepath.Join(s.root, sub), "file", sub)
		}
		phases[phase].make(t, s)
		// An upload that is too fast to measure saves no rate.
		list := inventoryDir(seedStateDir(s.stage, "cfg"), s.next.LayoutFingerprint)
		if _, err := os.Stat(list); err == nil {
			f, err := os.OpenFile(filepath.Join(list, "rate"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
			if err == nil {
				_, err = f.WriteString(`{"Rate":1000}`)
				err = errors.Join(err, f.Close())
			}
			if err != nil && !errors.Is(err, os.ErrExist) {
				t.Fatal(err)
			}
		}
		files := map[string][]string{}
		if err := filepath.WalkDir(s.stage, func(p string, d fs.DirEntry, err error) error {
			if err != nil || !d.Type().IsRegular() || strings.HasSuffix(p, ".lock") {
				return err
			}
			name, _, _ := strings.Cut(d.Name(), "-") // a hash can follow
			if rel, err := filepath.Rel(s.stage, p); err != nil {
				return err
			} else if strings.HasPrefix(rel, scratch) {
				name = "scratch"
			}
			files[name] = append(files[name], p)
			files["everything"] = append(files["everything"], p)
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		return s, files
	}
	for phase := range phases {
		_, files := start(t, phase)
		for file := range files {
			for how := range powerCuts {
				t.Run(phase+"/"+file+"/"+how, func(t *testing.T) {
					s, files := start(t, phase)
					if len(files[file]) == 0 {
						t.Fatal("nothing to damage")
					}
					for _, name := range files[file] {
						damageFile(t, name, how)
					}
					var errs []error
					for _, mode := range []string{phases[phase].next, "takeover"} {
						job, err := s.run(t, 50, mode)
						if err == nil {
							if wire := s.promote(t, job); wire != nil {
								s.holdsAll(t, wire)
								return
							}
							err = errors.New("the server refuses the part")
						}
						errs = append(errs, err)
					}
					t.Fatal("no restore point after two runs:", errors.Join(errs...))
				})
			}
		}
	}
}

// Without a marker nobody knows either whose list it is.
func TestSeedOwnerMissing(t *testing.T) {
	s := newSeriesServer(t, 3)
	s.slice(t, 1, "", "")
	if err := os.Remove(filepath.Join(seedStateDir(s.stage, "cfg"), "active.json")); err != nil {
		t.Fatal(err)
	}
	settledFile(t, s.root, "added", "later")
	s.holdsAll(t, s.slice(t, 20, "", "inventory_exhausted"))
}
