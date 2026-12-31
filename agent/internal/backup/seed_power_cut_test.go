package backup

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// What a power cut leaves of a file that was not flushed: NTFS restores the
// name and the length, but not the data.
var powerCuts = map[string]func([]byte) []byte{
	"zeroed": func(b []byte) []byte { return make([]byte, len(b)) },
	"empty":  func([]byte) []byte { return nil },
	"cut":    func(b []byte) []byte { return b[:len(b)/2] },
}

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
			s.holdsAll(t, s.slice(t, 20, "takeover", "inventory_exhausted"))
			if data, err := os.ReadFile(marker); err != nil || !strings.Contains(string(data), `"Layout":"layout"`) {
				t.Fatalf("owner not written again: %q %v", data, err)
			}
		})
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

// Whatever file a power cut damages, the second next run at the latest ends
// with a restore point that holds every source file.
func TestSeedPowerCutAnyFile(t *testing.T) {
	phases := map[string]func(*testing.T, *seriesServer){
		"first part": func(t *testing.T, s *seriesServer) { s.cutPower(t, 6) },
		"later part": func(t *testing.T, s *seriesServer) {
			s.slice(t, 2, "", "")
			s.cutPower(t, 6)
		},
		"between parts": func(t *testing.T, s *seriesServer) { s.slice(t, 2, "", "") },
		"last part": func(t *testing.T, s *seriesServer) {
			s.slice(t, 2, "", "")
			s.slice(t, 20, "", "inventory_exhausted")
			s.next.SliceKind = "reconcile"
			settledFile(t, s.root, "added", "later")
		},
		"cut in the last part": func(t *testing.T, s *seriesServer) {
			s.slice(t, 2, "", "")
			s.next.SliceKind = "reconcile"
			s.cutPower(t, 20)
		},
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
		phases[phase](t, s)
		files := map[string][]string{}
		if err := filepath.WalkDir(s.stage, func(p string, d fs.DirEntry, err error) error {
			if err != nil || !d.Type().IsRegular() || strings.HasSuffix(p, ".lock") {
				return err
			}
			name := d.Name()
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
					for _, name := range files[file] {
						damageFile(t, name, how)
					}
					var errs []error
					for range 2 {
						job, err := s.run(t, 50, "takeover")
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
