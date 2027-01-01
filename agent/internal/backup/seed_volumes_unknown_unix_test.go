//go:build unix

package backup

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// volumeSeries is a series whose first part stores v/data from another volume.
type volumeSeries struct {
	*seriesServer
	child       string
	info        os.FileInfo
	state, list string
	ran         int // runs of the last part
}

func newVolumeSeries(t *testing.T) *volumeSeries {
	t.Helper()
	s := &volumeSeries{seriesServer: newSeriesServer(t, 30)}
	if err := os.Mkdir(filepath.Join(s.root, "v"), 0755); err != nil {
		t.Fatal(err)
	}
	s.child = settledFile(t, filepath.Join(s.root, "v"), "data", "k")
	info, err := os.Stat(s.child)
	if err != nil {
		t.Fatal(err)
	}
	s.info = info
	if first := s.slice(t, 29, "", ""); !holds(first, s.child) {
		t.Fatal("v/data is not in the first part")
	}
	s.state = seedStateDir(s.stage, "cfg")
	s.list = inventoryDir(s.state, s.next.LayoutFingerprint)
	s.recordVolume(t, "v")
	return s
}

// recordVolume writes the list as a walk with v mounted leaves it. A
// second call goes back.
func (s *volumeSeries) recordVolume(t *testing.T, rel string) {
	t.Helper()
	changeRecordedVolume(t, s.stage, rel)
	data, err := os.ReadFile(filepath.Join(s.list, "directories"))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(s.list, "cursor"))
	if err != nil {
		t.Fatal(err)
	}
	var c map[string]any
	if err := json.Unmarshal(raw[sha256.Size:], &c); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(data)
	c["QueueHash"] = sum[:]
	body, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	check := sha256.Sum256(body)
	if err := os.WriteFile(filepath.Join(s.list, "cursor"), append(check[:], body...), 0600); err != nil {
		t.Fatal(err)
	}
}

// unmount leaves the plain folder below the mount point.
func (s *volumeSeries) unmount(t *testing.T, stray bool) {
	t.Helper()
	if err := os.Remove(s.child); err != nil {
		t.Fatal(err)
	}
	if stray {
		settledFile(t, filepath.Dir(s.child), "stray", "local")
	}
}

func (s *volumeSeries) mount(t *testing.T) {
	t.Helper()
	settledFile(t, filepath.Dir(s.child), "data", "k")
	if err := os.Chtimes(s.child, s.info.ModTime(), s.info.ModTime()); err != nil {
		t.Fatal(err)
	}
}

func holds(snap *Snapshot, name string) bool {
	return slices.ContainsFunc(snap.Files, func(f SnapshotFile) bool { return f.SourcePath == name })
}

// damageOrRemove also covers a file that is gone or lost whole entries.
func damageOrRemove(t *testing.T, name, how string) {
	t.Helper()
	var err error
	switch how {
	case "missing":
		err = os.Remove(name)
	case "between entries":
		var data []byte
		if data, err = os.ReadFile(name); err == nil {
			err = os.WriteFile(name, data[:33], 0600)
		}
	default:
		damageFile(t, name, how)
	}
	if err != nil {
		t.Fatal(err)
	}
}

// close runs the last part as the server does: until it covers the selection,
// and never more than twice.
func (s *volumeSeries) close(t *testing.T) (*BackupJob, *Snapshot) {
	t.Helper()
	s.next.SliceKind = "reconcile"
	for range 2 {
		s.ran++
		job, err := s.run(t, 50, "")
		if err != nil {
			t.Fatal(err)
		}
		last := s.promote(t, job)
		if last == nil {
			t.Fatalf("the server refuses the part: %+v", job.SeedResult)
		}
		if last.CoverageKind == selectionComplete {
			s.holdsAll(t, last)
			return job, last
		}
	}
	t.Fatal("the series does not end")
	return nil, nil
}

func (s *volumeSeries) keptAndSaid(t *testing.T, job *BackupJob, last *Snapshot) {
	t.Helper()
	if !holds(last, s.child) {
		t.Errorf("v/data dropped, status %s, warning %q", job.Status, job.Warning)
	}
	if job.Status != jobStatusPartial || !strings.Contains(job.Warning, volumesUnknownWarning) {
		t.Errorf("not reported: status %s, warning %q", job.Status, job.Warning)
	}
	if s.ran != 1 {
		t.Errorf("the last part ran %d times", s.ran)
	}
}

// The volume goes away together with the owner of the list, before a part in
// the middle or before the last one.
func TestSeedVolumeMissingOwner(t *testing.T) {
	for _, how := range []string{"zeroed", "empty", "cut", "missing"} {
		for _, when := range []string{"middle", "last"} {
			for _, then := range []string{"stays away", "stays away, stray file", "comes back"} {
				t.Run(how+"/"+when+"/"+then, func(t *testing.T) {
					s := newVolumeSeries(t)
					damageOrRemove(t, filepath.Join(s.state, "active.json"), how)
					s.unmount(t, then == "stays away, stray file")
					if when == "middle" {
						if part := s.slice(t, 50, "", "inventory_exhausted"); !holds(part, s.child) {
							t.Fatal("dropped by a part in the middle")
						}
					}
					if then == "comes back" {
						s.mount(t)
					}
					job, last := s.close(t)
					s.keptAndSaid(t, job, last)
				})
			}
		}
	}
}

// Two files are damaged at once.
func TestSeedVolumeMissingPairs(t *testing.T) {
	hows := []string{"zeroed", "empty", "cut", "between entries", "missing"}
	for _, other := range []string{"active.json", "cursor"} {
		for _, first := range hows {
			for _, second := range hows {
				if first == "between entries" {
					continue // only the list has entries
				}
				for _, middle := range []bool{false, true} {
					name := other + " " + first + "/directories " + second
					if middle && other == "active.json" {
						continue // makes the list again, whatever is in it
					}
					if middle {
						name += "/middle"
					}
					t.Run(name, func(t *testing.T) {
						s := newVolumeSeries(t)
						dir := s.state
						if other == "cursor" {
							dir = s.list
						}
						damageOrRemove(t, filepath.Join(dir, other), first)
						damageOrRemove(t, filepath.Join(s.list, "directories"), second)
						s.unmount(t, true)
						if middle {
							s.slice(t, 50, "", "inventory_exhausted")
						}
						job, last := s.close(t)
						s.keptAndSaid(t, job, last)
					})
				}
			}
		}
	}
}

// The owner is whole, but its list is gone, and a part in the middle makes a
// new one.
func TestSeedVolumeMissingList(t *testing.T) {
	s := newVolumeSeries(t)
	if err := os.RemoveAll(s.list); err != nil {
		t.Fatal(err)
	}
	s.unmount(t, true)
	s.slice(t, 50, "", "inventory_exhausted")
	job, last := s.close(t)
	s.keptAndSaid(t, job, last)
}

// Damage to the mark itself, and a second power cut on the way.
func TestSeedVolumeMissingTwice(t *testing.T) {
	for _, what := range []string{"mark empty", "mark cut off from the owner", "retired"} {
		t.Run(what, func(t *testing.T) {
			s := newVolumeSeries(t)
			marker, mark := filepath.Join(s.state, "active.json"), filepath.Join(s.state, volumesUnknownFile)
			damageFile(t, marker, "zeroed")
			s.unmount(t, true)
			switch what {
			case "mark empty":
				s.slice(t, 1, "", "")
				if info, err := os.Stat(mark); err != nil || info.Size() != 0 {
					t.Fatal("not marked", err)
				}
			case "mark cut off from the owner":
				// The power failed right after the mark and the removals.
				state, err := openSeedState(s.state, false)
				if err != nil {
					t.Fatal(err)
				}
				err = errors.Join(trackVolumes(state.config, &s.next, false), removeInventory(state.config, s.next.LayoutFingerprint), os.Remove(marker))
				state.close()
				if err != nil {
					t.Fatal(err)
				}
			case "retired":
				// Ordinary backups removed the owner and its list. The parts
				// that this computer made are still the base of the next one.
				s.seedNow = func() time.Time { return time.Now().Add(31 * 24 * time.Hour) }
				if _, err := s.run(t, 50, "ordinary"); err != nil {
					t.Fatal(err)
				}
				s.seedNow = nil
				if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("not retired", err)
				}
			}
			s.slice(t, 50, "", "inventory_exhausted")
			job, last := s.close(t)
			s.keptAndSaid(t, job, last)
		})
	}
}

// With all volumes there and nothing failed, one last part ends the series.
// Deleted files stay in it, and the next ordinary backup drops them.
func TestSeedVolumesUnknownEnds(t *testing.T) {
	for _, lost := range []bool{false, true} {
		s := newVolumeSeries(t)
		deleted := filepath.Join(s.root, "f003")
		damageFile(t, filepath.Join(s.state, "active.json"), "zeroed")
		s.slice(t, 50, "", "inventory_exhausted")
		if err := os.Remove(deleted); err != nil {
			t.Fatal(err)
		}
		var job *BackupJob
		var last *Snapshot
		if lost {
			// The result of the last part gets lost. The job reports it later.
			s.next.SliceKind = "reconcile"
			if _, err := s.run(t, 50, "manifest"); err == nil {
				t.Fatal("result was not lost")
			}
			var err error
			if job, err = s.run(t, 50, "adopt"); err != nil {
				t.Fatal(err)
			}
			last, s.ran = s.promote(t, job), 1
		} else {
			job, last = s.close(t)
		}
		s.keptAndSaid(t, job, last)
		if !holds(last, deleted) || job.SeedResult.BytesRemaining != 0 || last.CoverageKind != selectionComplete || !last.Coverage.InventoryComplete {
			t.Errorf("kept %t, remaining %d, coverage %+v", holds(last, deleted), job.SeedResult.BytesRemaining, last.Coverage)
		}
		next, err := s.run(t, 50, "ordinary")
		if err != nil || next.Status != jobStatusCompleted {
			t.Fatal(next, err)
		}
		var wire Snapshot
		if err := json.Unmarshal(s.store.files[attestationOfStored(t, s.store, next.Snapshot.ID).ManifestKey], &wire); err != nil {
			t.Fatal(err)
		}
		s.holdsAll(t, &wire)
		if wire.BaseSnapshotID != last.ID || holds(&wire, deleted) || next.ReferencedFiles == 0 {
			t.Errorf("deleted file stays %t, base %q, references %d", holds(&wire, deleted), wire.BaseSnapshotID, next.ReferencedFiles)
		}
		// A new first part starts with a clean record.
		id := *s.next.SeriesID + "-next"
		s.next = SeedBlock{ProtocolVersion: 1, SeriesID: &id, Ordinal: 1, SliceKind: "seed", LayoutFingerprint: "layout", FilterFingerprint: "filter",
			SliceMaxSeconds: 3600, StopPublishSeconds: 900, LowWaterFraction: 0.1, ReserveSeconds: 7200}
		s.base, s.att, s.baseCount = "", nil, 0
		clear(s.promoted)
		s.slice(t, 50, "", "inventory_exhausted")
		if _, err := os.Stat(filepath.Join(seedStateDir(s.stage, "cfg"), volumesUnknownFile)); !errors.Is(err, os.ErrNotExist) {
			t.Error("the mark stays for the next series", err)
		}
	}
}

// A power cut in the first part leaves nothing that could be lost.
func TestSeedPowerCutFirstPartEndsComplete(t *testing.T) {
	for _, how := range []string{"zeroed", "empty", "cut", "missing"} {
		s := newSeriesServer(t, 6)
		s.cutPower(t, 6)
		damageOrRemove(t, filepath.Join(seedStateDir(s.stage, "cfg"), "active.json"), how)
		s.slice(t, 3, "takeover", "")
		s.slice(t, 20, "", "inventory_exhausted")
		s.next.SliceKind = "reconcile"
		job, err := s.run(t, 20, "")
		if err != nil || job.Status != jobStatusCompleted || job.Warning != "" {
			t.Fatalf("%s: %+v %v", how, job, err)
		}
		last := s.promote(t, job)
		if s.holdsAll(t, last); last.CoverageKind != selectionComplete || len(last.Coverage.UnknownSubtrees) != 0 {
			t.Fatalf("%s: %+v", how, last.Coverage)
		}
	}
}

// Other reasons make the list again too: a change of the exclusions, or a
// damaged list. Only a missing volume or a list without volumes needs the mark.
func TestSeedListMadeAgain(t *testing.T) {
	for _, reason := range []string{"exclusions", "segments", "cursor", "directories"} {
		for _, missing := range []bool{false, true} {
			name := reason
			if missing {
				name += "/volume missing"
			}
			t.Run(name, func(t *testing.T) {
				s := newVolumeSeries(t)
				if missing {
					s.unmount(t, true)
				} else {
					s.recordVolume(t, "v") // back to the volume that is there
				}
				if reason == "exclusions" {
					s.excludes, s.next.FilterFingerprint = []string{"*.tmp"}, "changed"
				} else {
					damageFile(t, filepath.Join(s.list, reason), "zeroed")
				}
				s.slice(t, 50, "", "inventory_exhausted")
				job, last := s.close(t)
				if missing || reason == "cursor" || reason == "directories" {
					s.keptAndSaid(t, job, last)
				} else if job.Status != jobStatusCompleted || job.Warning != "" || !holds(last, s.child) {
					t.Errorf("status %s, warning %q", job.Status, job.Warning)
				}
			})
		}
	}
}

// The selected folder itself was the volume.
func TestSeedListMadeAgainSelectedVolume(t *testing.T) {
	s := newVolumeSeries(t)
	s.recordVolume(t, "v")
	s.recordVolume(t, "")
	s.excludes, s.next.FilterFingerprint = []string{"*.tmp"}, "changed"
	s.unmount(t, true)
	s.slice(t, 50, "", "inventory_exhausted")
	job, last := s.close(t)
	s.keptAndSaid(t, job, last)
}

// While the volumes are unknown, a file became a folder and a folder a file.
func TestSeedVolumesUnknownKindChange(t *testing.T) {
	for _, file := range []string{"active.json", "directories", "end of directories"} {
		t.Run(file, func(t *testing.T) {
			s := newVolumeSeries(t)
			a, b := filepath.Join(s.root, "f004"), filepath.Join(s.root, "v")
			switch list := filepath.Join(s.list, "directories"); file {
			case "active.json":
				damageFile(t, filepath.Join(s.state, file), "zeroed")
			case "directories":
				damageFile(t, list, "zeroed")
			default:
				// The missing volume is found before the damage.
				data, err := os.ReadFile(list)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(list, append(data, make([]byte, 66)...), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := errors.Join(os.Remove(a), os.Mkdir(a, 0755), os.RemoveAll(b)); err != nil {
				t.Fatal(err)
			}
			inside := settledFile(t, a, "inside", "new")
			settledFile(t, s.root, "v", "a file at the mount point")
			job, last := s.close(t)
			s.keptAndSaid(t, job, last)
			if holds(last, a) {
				t.Error("the old file stays beside its folder")
			}
			if !strings.Contains(job.Warning, bothKindsWarning(b)) {
				t.Errorf("both kinds not named: %q", job.Warning)
			}
			out := t.TempDir()
			if _, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: last.ID, TargetPath: out, WorkRoot: t.TempDir()}, nil); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{inside, b} {
				want, _ := os.ReadFile(name)
				got, err := os.ReadFile(filepath.Join(out, RestoreKey(SnapshotFile{SourcePath: name})))
				if err != nil || string(got) != string(want) {
					t.Errorf("not restored: %s: %v", name, err)
				}
			}
		})
	}
}
