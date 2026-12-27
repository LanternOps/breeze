package backup

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/systemstate"
	"github.com/breeze-rmm/agent/internal/backup/vss"
)

const testGB = int64(1) << 30

// gbytes is n hundredths of a GB: 929 is the 9.29 GB limit seen in the field.
func gbytes(hundredths int64) int64 { return hundredths * testGB / 100 }

func shadowSpaceOf(drive, on string, limit, used int64) vss.ShadowStorage {
	return vss.ShadowStorage{Volume: drive, StorageVolume: on, LimitBytes: limit, UsedBytes: used, FreeBytes: 200 * testGB}
}

func TestSuggestedShadowLimit(t *testing.T) {
	for _, tc := range []struct {
		name              string
		limit, used, free int64
		want              int64
	}{
		{"the field case", gbytes(929), gbytes(910), 200 * testGB, 30},
		{"free space unknown", gbytes(929), gbytes(910), -1, 30},
		{"a tiny limit", testGB / 2, testGB / 2, 200 * testGB, 15},
		{"a large limit grows by no more than 100 GB", 500 * testGB, 450 * testGB, 4000 * testGB, 600},
		{"half of the free space stays free", gbytes(929), gbytes(910), 20 * testGB, 19},
		{"no room to grow", gbytes(929), gbytes(910), 2 * testGB, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := suggestedShadowLimit(vss.ShadowStorage{LimitBytes: tc.limit, UsedBytes: tc.used, FreeBytes: tc.free})
			if got != tc.want {
				t.Errorf("got %d GB, want %d GB", got, tc.want)
			}
		})
	}
}

const (
	advice30 = "vssadmin resize shadowstorage /For=C: /On=C: /MaxSize=30GB"
	near810  = "Shadow copies of C: used up to 8.1 GB of the 9.3 GB that Windows allows, and a backup stops if that space runs out, " +
		"so allow more by running this in Command Prompt as administrator on the device: " + advice30
	lost910 = "The VSS shadow copy of C: was lost during the backup, most likely because the space that Windows allows for shadow copies ran out " +
		"(9.1 GB of 9.3 GB used). The backup stopped after 1 of 2 files. To allow more space, run this in Command Prompt as administrator on the device: " + advice30
)

func TestShadowSpaceTexts(t *testing.T) {
	near := shadowSpaceOf("C:", "C:", gbytes(929), gbytes(300))
	near.HighestUsedBytes = gbytes(810)
	if got := shadowSpaceWarning(near); got != near810 {
		t.Errorf("got  %s\nwant %s", got, near810)
	}
	near.StorageVolume = "D:"
	want := "Shadow copies of C: used up to 8.1 GB of the 9.3 GB that Windows allows on D:, and a backup stops if that space runs out, " +
		"so allow more by running this in Command Prompt as administrator on the device: vssadmin resize shadowstorage /For=C: /On=D: /MaxSize=30GB"
	if got := shadowSpaceWarning(near); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	near.FreeBytes = testGB
	want = "Shadow copies of C: used up to 8.1 GB of the 9.3 GB that Windows allows on D:, and a backup stops if that space runs out, " +
		"so free up space on D: and then raise the limit with vssadmin resize shadowstorage"
	if got := shadowSpaceWarning(near); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	// The job joins its warnings with "; ".
	if strings.Contains(near810, ";") {
		t.Error("the warning reads as two")
	}

	lost := &shadowSpaceLostError{cause: errSourceSnapshotGone, storage: shadowSpaceOf("C:", "D:", gbytes(929), gbytes(910))}
	for _, tc := range []struct {
		uploaded, failed, total int
		want                    string
	}{
		{0, 0, 0, " used on D:). To allow more space, "},
		{3, 0, 9, " used on D:). The backup stopped after 3 of 9 files. To allow more space, "},
		{3, 2, 9, " used on D:). The backup stopped after 3 of 9 files (2 failed). To allow more space, "},
	} {
		err := sourceGoneError(lost, "id", tc.uploaded, tc.failed, tc.total, true)
		if !errors.Is(err, errSourceSnapshotGone) || !strings.Contains(err.Error(), tc.want) || !strings.HasSuffix(err.Error(), "/On=D: /MaxSize=30GB") {
			t.Errorf("%+v: %v", tc, err)
		}
	}
	lost.storage.FreeBytes = 0
	if err := sourceGoneError(lost, "id", 0, 0, 0, true); !strings.HasSuffix(err.Error(), " Free up space on D: and then raise the limit with vssadmin resize shadowstorage") {
		t.Error(err)
	}
}

// watchOver is a watch over C: whose shadow copy is a folder that exists.
func watchOver(t *testing.T, read func() (map[string]vss.ShadowStorage, error)) (*shadowSpaceWatch, string) {
	t.Helper()
	root := t.TempDir()
	provider := &fakeVSSProvider{storage: func([]string) (map[string]vss.ShadowStorage, error) { return read() }}
	return newShadowSpaceWatch(provider, &vss.VSSSession{ShadowPaths: map[string]string{"C:": root}}), root
}

func reported(w *shadowSpaceWatch, runErr error) *BackupJob {
	job := &BackupJob{VSSMetadata: &vss.VSSMetadata{}}
	w.report(job, runErr)
	return job
}

func TestShadowSpaceIsReadAboutOnceAMinute(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var reads int
		w, _ := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
			reads++
			return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", gbytes(929), gbytes(100))}, nil
		})
		// The progress of a busy backup asks far more often than that.
		for range 10*60 + 1 {
			w.poke()
			synctest.Wait()
			time.Sleep(time.Second)
		}
		if reads != 11 {
			t.Errorf("%d readings in 10 minutes", reads)
		}
		job := reported(w, nil)
		w.poke()
		synctest.Wait()
		if reads != 11 || len(job.VSSMetadata.ShadowStorage) != 1 {
			t.Errorf("%d readings after the end, metadata %+v", reads, job.VSSMetadata.ShadowStorage)
		}
	})
}

func TestShadowSpaceWarning(t *testing.T) {
	type reading struct{ limit, used int64 }
	field := func(used int64) reading { return reading{gbytes(929), used} }
	for _, tc := range []struct {
		name     string
		readings []reading
		warn     string
	}{
		{"close to the limit for a while", []reading{field(gbytes(100)), field(gbytes(810)), field(gbytes(200))}, near810},
		{"a small limit, little used", []reading{{testGB, testGB / 5}, {testGB, testGB / 2}, {testGB, testGB / 4}}, ""},
		{"just under 80 %", []reading{{100 * testGB, 79 * testGB}}, ""},
		{"no limit", []reading{{0, 500 * testGB}}, ""},
		{"somebody raised the limit during the backup", []reading{field(gbytes(900)), {30 * testGB, gbytes(910)}}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var reads int
				w, _ := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
					r := tc.readings[reads]
					reads++
					return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", r.limit, r.used)}, nil
				})
				var last reading
				var highest int64
				for _, last = range tc.readings {
					highest = max(highest, last.used)
					w.poke()
					synctest.Wait()
					time.Sleep(time.Minute)
				}
				job := reported(w, nil)
				if job.Warning != tc.warn {
					t.Errorf("got  %q\nwant %q", job.Warning, tc.warn)
				}
				want := shadowSpaceOf("C:", "C:", last.limit, last.used)
				want.HighestUsedBytes = highest
				if got := job.VSSMetadata.ShadowStorage; len(got) != 1 || got[0] != want {
					t.Errorf("recorded %+v, want %+v", got, want)
				}
			})
		})
	}
}

// Windows may answer slowly, wrongly or never. The backup notices none of it.
func TestShadowSpaceThatCannotBeRead(t *testing.T) {
	logs := captureBackupLog(t) // starts at info
	for name, read := range map[string]func() (map[string]vss.ShadowStorage, error){
		"error":   func() (map[string]vss.ShadowStorage, error) { return nil, errors.New("WMI is broken") },
		"panic":   func() (map[string]vss.ShadowStorage, error) { panic("WMI is broken") },
		"nothing": func() (map[string]vss.ShadowStorage, error) { return nil, nil },
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var reads int
				w, root := watchOver(t, func() (map[string]vss.ShadowStorage, error) { reads++; return read() })
				w.poke()
				synctest.Wait()
				time.Sleep(time.Minute)
				w.poke()
				synctest.Wait()
				if reads != 2 {
					t.Errorf("%d readings", reads)
				}
				gone := errors.New("gone")
				if err := w.explain(func(string) error { return gone })(root); err != gone {
					t.Errorf("explained with %v", err)
				}
				if job := reported(w, nil); job.Warning != "" || job.VSSMetadata.ShadowStorage != nil {
					t.Errorf("%q, %+v", job.Warning, job.VSSMetadata.ShadowStorage)
				}
			})
		})
	}
	// It says how things were at some other time.
	t.Run("a late answer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			w, _ := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
				time.Sleep(30 * time.Second)
				return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", gbytes(929), gbytes(929))}, nil
			})
			w.poke()
			time.Sleep(40 * time.Second)
			if job := reported(w, nil); job.Warning != "" || job.VSSMetadata.ShadowStorage != nil {
				t.Errorf("%q, %+v", job.Warning, job.VSSMetadata.ShadowStorage)
			}
		})
	})
	t.Run("no answer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var reads atomic.Int32
			answer := make(chan struct{})
			hang := func() (map[string]vss.ShadowStorage, error) {
				reads.Add(1)
				<-answer
				return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", gbytes(929), gbytes(929))}, nil
			}
			start := time.Now()
			w, _ := watchOver(t, hang)
			w.poke()
			synctest.Wait()
			if job := reported(w, nil); job.Warning != "" || time.Since(start) != 0 {
				t.Errorf("waited %s, %q", time.Since(start), job.Warning)
			}
			// As long as Windows owes an answer nobody asks again, neither this
			// backup nor the next.
			next, _ := watchOver(t, hang)
			for range 5 {
				next.poke()
				synctest.Wait()
				time.Sleep(time.Minute)
			}
			if reads.Load() != 1 {
				t.Errorf("%d readings wait", reads.Load())
			}
			close(answer)
			synctest.Wait()
			next.poke()
			synctest.Wait()
			if job := reported(next, nil); reads.Load() != 2 || job.Warning == "" {
				t.Errorf("%d readings, %q", reads.Load(), job.Warning)
			}
		})
	})
	if strings.Contains(logs.String(), "WMI is broken") || strings.Contains(logs.String(), "shadow copy space") {
		t.Errorf("logged above debug: %s", logs)
	}
}

// Windows frees the space when it deletes the copy. What it says afterwards
// must not hide why the copy went away.
func TestShadowSpaceAfterTheCopyIsGone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		used := gbytes(910)
		w, root := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
			return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", gbytes(929), used)}, nil
		})
		w.poke()
		synctest.Wait()
		used = 0
		if err := os.Remove(root); err != nil {
			t.Fatal(err)
		}
		for range 3 {
			time.Sleep(time.Minute)
			w.poke()
			synctest.Wait()
		}
		err := w.explain(func(string) error { return errSourceSnapshotGone })(filepath.Join(root, "file"))
		var lost *shadowSpaceLostError
		if !errors.Is(err, errSourceSnapshotGone) || !errors.As(err, &lost) || lost.storage.UsedBytes != gbytes(910) {
			t.Fatalf("%v", err)
		}
		// The drive is already named in the error.
		job := reported(w, err)
		if job.Warning != "" || len(job.VSSMetadata.ShadowStorage) != 1 || job.VSSMetadata.ShadowStorage[0].UsedBytes != gbytes(910) {
			t.Errorf("%q, %+v", job.Warning, job.VSSMetadata.ShadowStorage)
		}
	})
}

func TestShadowSpaceIsNotBlamedForAnotherLoss(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		readings := []int64{gbytes(900), gbytes(300)} // old restore points went away in between
		var reads int
		w, root := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
			reads++
			return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", gbytes(929), readings[reads-1])}, nil
		})
		for range readings {
			w.poke()
			synctest.Wait()
			time.Sleep(time.Minute)
		}
		cause := &fs.PathError{Op: "stat", Path: root, Err: fs.ErrNotExist}
		live := w.explain(func(p string) error {
			if p == "alive" {
				return nil
			}
			return cause
		})
		if err := live("alive"); err != nil {
			t.Error(err)
		}
		if err := live(root); err != error(cause) {
			t.Errorf("explained with %v", err)
		}
		if got := reported(w, cause).VSSMetadata.ShadowStorage; len(got) != 1 || got[0].UsedBytes != gbytes(300) || got[0].HighestUsedBytes != gbytes(900) {
			t.Errorf("recorded %+v", got)
		}
	})
	var none *shadowSpaceWatch
	if none.explain(nil) != nil {
		t.Error("a run without a shadow copy has something to defend")
	}
}

// ------- whole runs -------

// storageAnswers gives each reading the space in use, the last one again and
// again, and lets a run wait for readings.
type storageAnswers struct {
	used  []int64
	gone  atomic.Bool
	reads atomic.Int32
}

func (a *storageAnswers) read(volumes []string) (map[string]vss.ShadowStorage, error) {
	n := int(a.reads.Add(1))
	used := a.used[min(n, len(a.used))-1]
	if a.gone.Load() {
		used = 0
	}
	return map[string]vss.ShadowStorage{volumes[0]: shadowSpaceOf("C:", "C:", gbytes(929), used)}, nil
}

// wait returns when n more readings have begun, so all before them are done.
func (a *storageAnswers) wait(t *testing.T, n int32) {
	want := a.reads.Load() + n
	for end := time.Now().Add(20 * time.Second); a.reads.Load() < want; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Error("the shadow copy space is not read while the backup runs")
			return
		}
	}
}

func fastShadowSpaceReadings(t *testing.T) {
	t.Helper()
	t.Cleanup(setProgressKeepaliveIntervalForTest(time.Millisecond))
	t.Cleanup(setProgressThrottleForTest(0))
	old := shadowSpaceInterval
	shadowSpaceInterval = 0
	t.Cleanup(func() { shadowSpaceInterval = old })
	t.Cleanup(setShadowRootConfirmDelayForTest(0))
	t.Cleanup(setUploadRetryDelayForTest(0))
}

type heldUploadProvider struct {
	*mockProvider
	before func(remotePath string) error
}

func (p *heldUploadProvider) Upload(localPath, remotePath string) error {
	if err := p.before(remotePath); err != nil {
		return err
	}
	return p.mockProvider.Upload(localPath, remotePath)
}

func checkRecordedSpace(t *testing.T, job *BackupJob, used, highest int64) {
	t.Helper()
	data, err := json.Marshal(job)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		VSSMetadata struct{ ShadowStorage string }
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	var got []vss.ShadowStorage
	if err := json.Unmarshal([]byte(wire.VSSMetadata.ShadowStorage), &got); err != nil {
		t.Fatalf("%q: %v", wire.VSSMetadata.ShadowStorage, err)
	}
	want := vss.ShadowStorage{Volume: "C:", StorageVolume: "C:", LimitBytes: gbytes(929), UsedBytes: used, HighestUsedBytes: highest}
	if len(got) != 1 || got[0] != want {
		t.Errorf("recorded %+v, want %+v", got, want)
	}
}

// The space is read for as long as the run reads from the shadow copy, in
// every kind of backup.
func TestBackupReportsShadowSpace(t *testing.T) {
	used := []int64{gbytes(100), gbytes(810), gbytes(200)}
	bothPasses(t, func(t *testing.T, streaming bool) {
		for _, kind := range []string{"files", "image", "stopped"} {
			t.Run(kind, func(t *testing.T) {
				fastShadowSpaceReadings(t)
				if kind == "image" {
					var opts []systemstate.CollectOptions
					stubCollectSystemStateOpts(t, &opts)
				}
				shadowRoot, srcDir := t.TempDir(), t.TempDir()
				createTempFile(t, shadowedSourceDir(t, shadowRoot, srcDir), "a.txt", "alpha")
				volume := filepath.VolumeName(srcDir)
				answers := &storageAnswers{used: used}
				var m *BackupManager
				store := &heldUploadProvider{mockProvider: newMockProvider()}
				store.before = func(key string) error {
					if path.Base(key) == "a.txt.gz" {
						answers.wait(t, 4)
						if kind == "stopped" {
							m.mu.Lock()
							defer m.mu.Unlock()
							m.jobCancel()
						}
					}
					return nil
				}
				m = NewBackupManager(BackupConfig{
					Provider: store, Paths: []string{srcDir}, StagingDir: t.TempDir(), SystemStateEnabled: kind == "image", VSSEnabled: true,
					VSSProvider: &fakeVSSProvider{storage: answers.read, session: &vss.VSSSession{
						ID: "set", ShadowPaths: map[string]string{volume: shadowRoot}, CreatedAt: time.Now().UTC(),
					}},
				})
				m.SetProgressFn(func(RunProgress) {})
				var stream *streamRun
				delivered := ""
				if streaming {
					// The server gets what the job holds at this moment.
					stream = &streamRun{consume: func(job *BackupJob, _ error, _ ResultFileIndex) {
						delivered = job.Warning
						checkRecordedSpace(t, job, gbytes(200), gbytes(810))
					}}
				}
				job, err := m.runWithPass(t.Context(), nil, stream)
				if streaming && strings.Count(delivered, near810) != 1 {
					t.Errorf("delivered with the warning %q", delivered)
				}
				if kind == "stopped" {
					if !errors.Is(err, errBackupStopped) {
						t.Fatal(err)
					}
				} else if err != nil || job.Status != jobStatusCompleted {
					t.Fatal(job.Status, err)
				}
				if strings.Count(job.Warning, near810) != 1 {
					t.Errorf("warning %q", job.Warning)
				}
				checkRecordedSpace(t, job, gbytes(200), gbytes(810))
			})
		}
	})
	t.Run("in parts", func(t *testing.T) {
		fastShadowSpaceReadings(t)
		s, _, _ := shadowedSeries(t)
		answers := &storageAnswers{used: used}
		s.vss.storage = answers.read
		s.progress = func(RunProgress) {}
		var waited atomic.Bool
		s.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
			if waited.CompareAndSwap(false, true) {
				answers.wait(t, 4)
			}
			return f.ReadDir(n)
		}
		job, err := s.run(t, 100, "")
		if err != nil || !waited.Load() || strings.Count(job.Warning, near810) != 1 {
			t.Fatalf("%q: %v", job.Warning, err)
		}
		checkRecordedSpace(t, job, gbytes(200), gbytes(810))
	})
}

func TestBackupSaysWhyTheShadowCopyWasLost(t *testing.T) {
	for _, tc := range []struct {
		name string
		used int64
		want string // empty is the text without a cause
	}{
		{"the space ran out", gbytes(910), lost910},
		{"something else", gbytes(300), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bothPasses(t, func(t *testing.T, streaming bool) {
				fastShadowSpaceReadings(t)
				shadowRoot, srcDir := t.TempDir(), t.TempDir()
				shadowed := shadowedSourceDir(t, shadowRoot, srcDir)
				createTempFile(t, shadowed, "a.txt", "alpha")
				createTempFile(t, shadowed, "b.txt", "bravo")
				volume := filepath.VolumeName(srcDir)
				answers := &storageAnswers{used: []int64{tc.used}}
				store := &heldUploadProvider{mockProvider: newMockProvider(), before: func(key string) error {
					if path.Base(key) != "b.txt.gz" {
						return nil
					}
					if !answers.gone.Load() {
						answers.wait(t, 2)
						loseShadow(t, shadowRoot)
						answers.gone.Store(true)
						answers.wait(t, 3)
					}
					return errors.New("refused")
				}}
				t.Cleanup(func() { _ = os.RemoveAll(shadowRoot + ".gone") })
				m := NewBackupManager(BackupConfig{
					Provider: store, Paths: []string{srcDir}, StagingDir: t.TempDir(), VSSEnabled: true,
					VSSProvider: &fakeVSSProvider{storage: answers.read, session: &vss.VSSSession{
						ID: "set", ShadowPaths: map[string]string{volume: shadowRoot}, CreatedAt: time.Now().UTC(),
					}},
				})
				m.SetProgressFn(func(RunProgress) {})
				var stream *streamRun
				if streaming {
					stream = &streamRun{}
				}
				job, err := m.runWithPass(t.Context(), nil, stream)
				want := tc.want
				if want == "" {
					want = errSourceSnapshotGone.Error() + ": " + shadowRoot + " (aborted after 1 of 2 files uploaded, 0 failed)"
				}
				if !errors.Is(err, errSourceSnapshotGone) || err.Error() != want || job.Error.Error() != want {
					t.Errorf("got  %v\nwant %s", err, want)
				}
				if job.Warning != "" {
					t.Errorf("warning %q", job.Warning)
				}
				checkRecordedSpace(t, job, tc.used, tc.used)
			})
		})
	}
}
