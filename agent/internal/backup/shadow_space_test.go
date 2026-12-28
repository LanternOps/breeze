package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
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

// storageVSSProvider is a fakeVSSProvider that also knows about the space for
// shadow copies, so a run with it is watched.
type storageVSSProvider struct {
	*fakeVSSProvider

	// storage answers what space Windows gives shadow copies, nil for no answer.
	storage func(shadows map[string]string) (map[string]vss.ShadowStorage, error)

	// loss answers what Windows wrote down about a lost copy, nil for an error.
	loss func(volume, root string, since time.Time) (vss.ShadowLoss, error)
}

func (f *storageVSSProvider) ReadShadowStorage(shadows map[string]string) (map[string]vss.ShadowStorage, error) {
	if f.storage == nil {
		return nil, nil
	}
	return f.storage(shadows)
}

func (f *storageVSSProvider) ShadowCopyLoss(ctx context.Context, volume, root string, since time.Time) (vss.ShadowLoss, error) {
	if f.loss == nil {
		return vss.ShadowLossUnknown, vss.ErrVSSNotSupported
	}
	if err := ctx.Err(); err != nil {
		return vss.ShadowLossUnknown, err
	}
	return f.loss(volume, root, since)
}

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
		"(9.1 GB of 9.3 GB used at the last check). The backup stopped after 1 of 2 files. To allow more space, run this in Command Prompt as administrator on the device: " + advice30
	limit300 = "The VSS shadow copy of C: was lost during the backup because the space that Windows allows for shadow copies ran out " +
		"(3.0 GB of 9.3 GB used at the last check). The backup stopped after 1 of 2 files. To allow more space, run this in Command Prompt as administrator on the device: " + advice30
	busy = "The VSS shadow copy of C: was lost during the backup because C: was too busy for Windows to make room for the copy in time. " +
		"The backup stopped after 1 of 2 files. Plan the backup for a time when C: is less busy"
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
		{0, 0, 0, " used on D: at the last check). To allow more space, "},
		{3, 0, 9, " used on D: at the last check). The backup stopped after 3 of 9 files. To allow more space, "},
		{3, 2, 9, " used on D: at the last check). The backup stopped after 3 of 9 files (2 failed). To allow more space, "},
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
	lost.loss = vss.ShadowLossBusy
	want = "The VSS shadow copy of C: was lost during the backup because D: was too busy for Windows to make room for the copy in time. Plan the backup for a time when D: is less busy"
	if err := sourceGoneError(lost, "id", 0, 0, 0, true); err.Error() != want {
		t.Errorf("got  %s\nwant %s", err, want)
	}
	lost.loss = vss.ShadowLossFull
	want = "The VSS shadow copy of C: was lost during the backup because D: was full and Windows had no space left for the copy. Free up space on D: before the next backup"
	if err := sourceGoneError(lost, "id", 0, 0, 0, true); err.Error() != want {
		t.Errorf("got  %s\nwant %s", err, want)
	}
	lost.loss = vss.ShadowLossNoRoom
	want = "The VSS shadow copy of C: was lost during the backup because Windows could not make more room for the copy on D:. " +
		"Check the free space on D: and the errors in the Windows System log"
	if err := sourceGoneError(lost, "id", 0, 0, 0, true); err.Error() != want {
		t.Errorf("got  %s\nwant %s", err, want)
	}
	// Without a reading nobody knows which drive keeps the copies.
	lost.loss, lost.storage.StorageVolume = vss.ShadowLossFull, ""
	want = "The VSS shadow copy of C: was lost during the backup because the drive that keeps the copy was full and Windows had no space left for the copy. " +
		"Free up space on the drive that keeps the copy before the next backup"
	if err := sourceGoneError(lost, "id", 0, 0, 0, true); err.Error() != want {
		t.Errorf("got  %s\nwant %s", err, want)
	}
	// Windows named the limit, but its size could not be read.
	lost.loss, lost.storage = vss.ShadowLossLimit, vss.ShadowStorage{Volume: "C:", StorageVolume: "C:", FreeBytes: -1}
	want = "The VSS shadow copy of C: was lost during the backup because the space that Windows allows for shadow copies ran out. " +
		"Raise the limit with vssadmin resize shadowstorage"
	if err := sourceGoneError(lost, "id", 0, 0, 0, true); err.Error() != want {
		t.Errorf("got  %s\nwant %s", err, want)
	}
}

// watchOver is a watch over C: whose shadow copy is a folder that exists.
func watchOver(t *testing.T, read func() (map[string]vss.ShadowStorage, error)) (*shadowSpaceWatch, string) {
	t.Helper()
	w, root, _ := watchProvider(t, read)
	return w, root
}

func watchProvider(t *testing.T, read func() (map[string]vss.ShadowStorage, error)) (*shadowSpaceWatch, string, *storageVSSProvider) {
	t.Helper()
	root := t.TempDir()
	provider := &storageVSSProvider{storage: func(shadows map[string]string) (map[string]vss.ShadowStorage, error) {
		if len(shadows) != 1 || shadows["C:"] != root {
			t.Errorf("asked about %v", shadows)
		}
		return read()
	}}
	return newShadowSpaceWatch(t.Context(), provider, &vss.VSSSession{ShadowPaths: map[string]string{"C:": root}, CreatedAt: time.Now()}), root, provider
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
	type reading struct {
		limit, used int64
		older       int
	}
	field := func(used int64, older int) reading { return reading{gbytes(929), used, older} }
	for _, tc := range []struct {
		name     string
		readings []reading
		warn     string
	}{
		{"close to the limit for a while", []reading{field(gbytes(100), 0), field(gbytes(810), 0), field(gbytes(200), 0)}, near810},
		{"a small limit, little used", []reading{{testGB, testGB / 5, 0}, {testGB, testGB / 2, 0}, {testGB, testGB / 4, 0}}, ""},
		{"just under 80 %", []reading{{100 * testGB, 79 * testGB, 0}}, ""},
		{"no limit", []reading{{0, 500 * testGB, 0}}, ""},
		{"somebody raised the limit during the backup", []reading{field(gbytes(900), 0), {30 * testGB, gbytes(910), 0}}, ""},
		// Windows deletes older copies first.
		{"older copies are left", []reading{field(gbytes(900), 2), field(gbytes(920), 1)}, ""},
		{"unknown whether older copies are left", []reading{field(gbytes(900), -1)}, ""},
		{"close before the older copies went, not after", []reading{field(gbytes(910), 1), field(gbytes(300), 0)}, ""},
		{"close before and after the older copies went", []reading{field(gbytes(910), 1), field(gbytes(810), 0), field(gbytes(300), 0)}, near810},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var reads int
				answer := func(r reading) vss.ShadowStorage {
					s := shadowSpaceOf("C:", "C:", r.limit, r.used)
					s.OlderCopies = r.older
					return s
				}
				w, _ := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
					reads++
					return map[string]vss.ShadowStorage{"C:": answer(tc.readings[reads-1])}, nil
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
				want := answer(last)
				want.HighestUsedBytes = highest
				if got := job.VSSMetadata.ShadowStorage; len(got) != 1 || got[0] != want {
					t.Errorf("recorded %+v, want %+v", got, want)
				}
			})
		})
	}
}

// Numbers that come with an error are shown all the same.
func TestShadowSpaceNextToAnError(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := shadowSpaceOf("C:", "C:", gbytes(929), gbytes(900))
		s.OlderCopies = -1
		w, _ := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
			return map[string]vss.ShadowStorage{"C:": s}, errors.New("the copies could not be listed")
		})
		w.poke()
		synctest.Wait()
		if job := reported(w, nil); job.Warning != "" || len(job.VSSMetadata.ShadowStorage) != 1 {
			t.Errorf("%q, %+v", job.Warning, job.VSSMetadata.ShadowStorage)
		}
	})
}

// What Windows wrote down decides. Without it the last reading does.
func TestShadowSpaceLossIsLookedUp(t *testing.T) {
	const plain = "gone"
	for _, tc := range []struct {
		name  string
		used  int64 // -1 when nothing could be read
		older int
		loss  func(n int) (vss.ShadowLoss, error) // the n-th question
		want  string
		asked int
		took  time.Duration
	}{
		{"the limit, although little was used", gbytes(300), 0, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossLimit, nil },
			"because the space that Windows allows", 1, 0},
		{"the limit, nothing else known", -1, 0, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossLimit, nil },
			"because the space that Windows allows", 1, 0},
		{"busy, although nearly full", gbytes(910), 0, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossBusy, nil },
			"because C: was too busy", 1, 0},
		{"the drive was full", gbytes(910), 0, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossFull, nil },
			"because C: was full", 1, 0},
		{"no more room, no reason", gbytes(910), 0, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossNoRoom, nil },
			"because Windows could not make more room for the copy on C:", 1, 0},
		{"busy, nothing else known", -1, 0, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossBusy, nil },
			"because the drive that keeps the copy was too busy", 1, 0},
		{"written a moment later", gbytes(300), 0, func(n int) (vss.ShadowLoss, error) { return vss.ShadowLoss(n - 1), nil },
			"because the space that Windows allows", 2, shadowLossRetry},
		{"nothing written, nearly full", gbytes(910), 0, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossUnknown, nil },
			"most likely because", 2, shadowLossRetry},
		{"nothing written, nearly full, unknown whether older copies were left", gbytes(910), -1, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossUnknown, nil },
			"most likely because", 2, shadowLossRetry},
		{"nothing written, older copies were left", gbytes(910), 1, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossUnknown, nil },
			plain, 2, shadowLossRetry},
		{"nothing written, little used", gbytes(300), 0, func(int) (vss.ShadowLoss, error) { return vss.ShadowLossUnknown, nil },
			plain, 2, shadowLossRetry},
		{"the log cannot be read", gbytes(910), 0, func(int) (vss.ShadowLoss, error) { return 0, errors.New("no access") },
			"most likely because", 1, 0},
		{"the log is slow", gbytes(300), 0, func(int) (vss.ShadowLoss, error) {
			time.Sleep(shadowLossTimeout)
			return vss.ShadowLossUnknown, nil
		}, plain, 1, shadowLossTimeout},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				w, root, provider := watchProvider(t, func() (map[string]vss.ShadowStorage, error) {
					if tc.used < 0 {
						return nil, errors.New("WMI is broken")
					}
					s := shadowSpaceOf("C:", "C:", gbytes(929), tc.used)
					s.OlderCopies = tc.older
					return map[string]vss.ShadowStorage{"C:": s}, nil
				})
				var asked atomic.Int32 // a call that was given up on may still count
				start := time.Now()
				provider.loss = func(volume, copyOf string, since time.Time) (vss.ShadowLoss, error) {
					if volume != "C:" || copyOf != root {
						t.Errorf("asked about %s of %s", copyOf, volume)
					}
					wantSince := start.Add(2*time.Minute - shadowLossSlack)
					if !since.Equal(wantSince) {
						t.Errorf("asked since %s, want %s", since.Sub(start), wantSince.Sub(start))
					}
					return tc.loss(int(asked.Add(1)))
				}
				for range 3 { // seen at 0, 1 and 2 minutes
					w.poke()
					synctest.Wait()
					time.Sleep(time.Minute)
				}
				if err := os.Remove(root); err != nil {
					t.Fatal(err)
				}
				w.poke()
				synctest.Wait()

				live := w.explain(func(string) error { return fmt.Errorf("%w: %s", errSourceSnapshotGone, plain) })
				before := time.Now()
				err := live(root)
				if took := time.Since(before); took != tc.took {
					t.Errorf("took %s, want %s", took, tc.took)
				}
				// Several uploads can notice the loss. Windows is asked for one.
				if again := live(root); again.Error() != err.Error() || time.Since(before) != tc.took {
					t.Errorf("then said %v after %s", again, time.Since(before))
				}
				if !errors.Is(err, errSourceSnapshotGone) || !strings.Contains(err.Error(), tc.want) || int(asked.Load()) != tc.asked {
					t.Errorf("asked %d times: %v", asked.Load(), err)
				}
				if strings.Contains(tc.want, "most likely") != strings.Contains(err.Error(), "most likely") {
					t.Error(err)
				}
				if job := reported(w, err); tc.want != plain && job.Warning != "" {
					t.Errorf("also warned %q", job.Warning)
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

// Whatever Windows does not answer, the end of a run does not wait for it.
func TestShadowSpaceNeverHoldsUpARun(t *testing.T) {
	reading := func(used int64) map[string]vss.ShadowStorage {
		return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", gbytes(929), used)}
	}
	t.Run("the shadow copy does not answer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var reads, stats atomic.Int32
			answer := make(chan struct{})
			t.Cleanup(setSnapshotRootStatForTest(func(name string) (os.FileInfo, error) {
				if stats.Add(1) > 1 {
					<-answer
				}
				return os.Stat(name)
			}))
			w, _ := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
				return reading(gbytes(100) * int64(reads.Add(1))), nil
			})
			for range 2 {
				w.poke()
				synctest.Wait()
				time.Sleep(time.Minute)
			}
			start := time.Now()
			job := reported(w, nil)
			if took := time.Since(start); took != 0 {
				t.Errorf("waited %s", took)
			}
			// Nobody asks again until this call has ended.
			next, _ := watchOver(t, func() (map[string]vss.ShadowStorage, error) { reads.Add(1); return nil, nil })
			next.poke()
			synctest.Wait()
			if reads.Load() != 2 {
				t.Errorf("%d readings", reads.Load())
			}
			close(answer)
			synctest.Wait()
			// The late answer changes nothing any more.
			if got := job.VSSMetadata.ShadowStorage; len(got) != 1 || got[0].UsedBytes != gbytes(100) || w.drives["C:"].UsedBytes != gbytes(100) {
				t.Errorf("recorded %+v, holds %+v", got, w.drives)
			}
			reported(next, nil)
		})
	})
	t.Run("the event log does not answer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			w, root, provider := watchProvider(t, func() (map[string]vss.ShadowStorage, error) { return reading(gbytes(100)), nil })
			answer := make(chan struct{})
			provider.loss = func(string, string, time.Time) (vss.ShadowLoss, error) {
				<-answer // does not care about its context
				return vss.ShadowLossLimit, nil
			}
			w.poke()
			synctest.Wait()
			start := time.Now()
			err := w.explain(func(string) error { return errSourceSnapshotGone })(root)
			if took := time.Since(start); took != shadowLossTimeout || err != errSourceSnapshotGone {
				t.Errorf("after %s: %v", took, err)
			}
			reported(w, err)
			close(answer)
			synctest.Wait()
		})
	})
	t.Run("the run is stopped while the event log is read", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			ctx, stop := context.WithCancel(t.Context())
			provider := &storageVSSProvider{loss: func(string, string, time.Time) (vss.ShadowLoss, error) {
				return vss.ShadowLossUnknown, nil
			}}
			w := newShadowSpaceWatch(ctx, provider, &vss.VSSSession{ShadowPaths: map[string]string{"C:": "root"}})
			start := time.Now()
			time.AfterFunc(time.Second, stop)
			err := w.explain(func(string) error { return errSourceSnapshotGone })("root")
			if took := time.Since(start); took != time.Second || err != errSourceSnapshotGone {
				t.Errorf("after %s: %v", took, err)
			}
		})
	})
	// A busy drive slows WMI down and costs the copy at the same time.
	for _, tc := range []struct {
		name    string
		slow    time.Duration
		earlier bool // the reading is of a backup that ended a day ago
	}{
		{"a reading is slow when the copy is lost", 6 * time.Second, false},
		{"a reading hangs when the copy is lost", 1000 * time.Hour, false},
		{"a reading of an earlier backup still hangs", 1000 * time.Hour, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				hang := func() (map[string]vss.ShadowStorage, error) { time.Sleep(tc.slow); return nil, nil }
				w, root, provider := watchProvider(t, hang)
				w.poke()
				synctest.Wait()
				if tc.earlier {
					reported(w, nil)
					time.Sleep(24 * time.Hour)
					w, root, provider = watchProvider(t, hang)
				}
				provider.loss = func(string, string, time.Time) (vss.ShadowLoss, error) { return vss.ShadowLossLimit, nil }
				start := time.Now()
				err := w.explain(func(string) error { return errSourceSnapshotGone })(root)
				if took := time.Since(start); took != 0 || !strings.Contains(err.Error(), "because the space that Windows allows") {
					t.Errorf("after %s: %v", took, err)
				}
				reported(w, err)
				time.Sleep(tc.slow) // the reading ends
			})
		})
	}
}

// Windows can answer for a lost copy with an error nobody expected. The reading
// from then on is of an empty storage.
func TestShadowSpaceWithoutASightOfTheCopy(t *testing.T) {
	for _, tc := range []struct {
		name string
		seen bool // the root answered at first
		want int64
	}{
		{"was seen before", true, gbytes(910)},
		{"never answered", false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				silent := !tc.seen
				t.Cleanup(setSnapshotRootStatForTest(func(name string) (os.FileInfo, error) {
					if silent {
						return nil, &fs.PathError{Op: "stat", Path: name, Err: errors.New("the device is not ready")}
					}
					return os.Stat(name)
				}))
				used := gbytes(910)
				w, _ := watchOver(t, func() (map[string]vss.ShadowStorage, error) {
					return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", gbytes(929), used)}, nil
				})
				w.poke()
				synctest.Wait()
				time.Sleep(time.Minute)
				silent, used = true, 0
				w.poke()
				synctest.Wait()
				got := reported(w, nil).VSSMetadata.ShadowStorage
				if len(got) != 1 || got[0].UsedBytes != tc.want || got[0].HighestUsedBytes != gbytes(910) {
					t.Errorf("recorded %+v", got)
				}
			})
		})
	}
}

// 35 says that the storage could not grow and 25 that it could not in time. On a
// drive without free space both have the same reason.
func TestShadowSpaceNoRoomOnAFullDrive(t *testing.T) {
	const full, noRoom, busy = "because D: was full", "because Windows could not make more room for the copy on D:", "because D: was too busy"
	for _, tc := range []struct {
		name string
		loss vss.ShadowLoss
		free int64
		want string
	}{
		{"no room, nothing free", vss.ShadowLossNoRoom, 0, full},
		{"no room, almost nothing free", vss.ShadowLossNoRoom, testGB - 1, full},
		{"no room, space free", vss.ShadowLossNoRoom, testGB, noRoom},
		{"no room, unknown", vss.ShadowLossNoRoom, -1, noRoom},
		{"busy, almost nothing free", vss.ShadowLossBusy, testGB - 1, full},
		{"busy, space free", vss.ShadowLossBusy, testGB, busy},
		{"busy, unknown", vss.ShadowLossBusy, -1, busy},
		{"the limit, almost nothing free", vss.ShadowLossLimit, testGB - 1, "because the space that Windows allows"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				w, root, provider := watchProvider(t, func() (map[string]vss.ShadowStorage, error) {
					s := shadowSpaceOf("C:", "D:", gbytes(929), gbytes(300))
					s.FreeBytes = tc.free
					return map[string]vss.ShadowStorage{"C:": s}, nil
				})
				provider.loss = func(string, string, time.Time) (vss.ShadowLoss, error) { return tc.loss, nil }
				w.poke()
				synctest.Wait()
				err := w.explain(func(string) error { return errSourceSnapshotGone })(root)
				if !strings.Contains(err.Error(), tc.want) {
					t.Error(err)
				}
				reported(w, err)
			})
		})
	}
}

// Events count from shortly before the copy was last seen, but not from before
// it was made. It is looked at whatever Windows says about its storage.
func TestShadowSpaceEventsCountFrom(t *testing.T) {
	storage := func() (map[string]vss.ShadowStorage, error) {
		return map[string]vss.ShadowStorage{"C:": shadowSpaceOf("C:", "C:", gbytes(929), gbytes(100))}, nil
	}
	for _, tc := range []struct {
		name string
		read func() (map[string]vss.ShadowStorage, error)
		run  time.Duration // a whole number of minutes, each with a reading
		want time.Duration // after the copy was made
	}{
		{"right after the copy was made", storage, 0, 0},
		{"after three hours", storage, 3 * time.Hour, 3*time.Hour - shadowLossSlack},
		{"after three hours without a storage", func() (map[string]vss.ShadowStorage, error) { return nil, nil }, 3 * time.Hour, 3*time.Hour - shadowLossSlack},
		{"after three hours of errors", func() (map[string]vss.ShadowStorage, error) { return nil, errors.New("WMI is broken") }, 3 * time.Hour, 3*time.Hour - shadowLossSlack},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				made := time.Now()
				w, root, provider := watchProvider(t, tc.read)
				var since time.Time
				provider.loss = func(_, _ string, from time.Time) (vss.ShadowLoss, error) {
					since = from
					return vss.ShadowLossFull, nil
				}
				for {
					w.poke()
					synctest.Wait()
					if time.Since(made) >= tc.run {
						break
					}
					time.Sleep(time.Minute)
				}
				err := w.explain(func(string) error { return errSourceSnapshotGone })(root)
				if got := since.Sub(made); got != tc.want {
					t.Errorf("events count from %s after the copy was made, want %s", got, tc.want)
				}
				reported(w, err)
			})
		})
	}
}

// Whether the command works once the backup has let go of its copy is being
// tried on Windows. The answer must need one edit.
func TestOneChoiceOfTheCommand(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "shadow_space.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	ast.Inspect(file, func(node ast.Node) bool {
		if lit, ok := node.(*ast.BasicLit); ok && strings.Contains(lit.Value, "vssadmin") {
			n++
		}
		return true
	})
	if n != 1 {
		t.Errorf("the command is written in %d places", n)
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

func (a *storageAnswers) read(shadows map[string]string) (map[string]vss.ShadowStorage, error) {
	n := int(a.reads.Add(1))
	used := a.used[min(n, len(a.used))-1]
	if a.gone.Load() {
		used = 0
	}
	found := map[string]vss.ShadowStorage{}
	for volume := range shadows {
		found[volume] = shadowSpaceOf("C:", "C:", gbytes(929), used)
	}
	return found, nil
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
	// A call the run no longer waited for ends before the next test begins.
	t.Cleanup(func() {
		for _, slot := range []chan struct{}{shadowSpaceSlot, shadowEventSlot} {
			slot <- struct{}{}
			<-slot
		}
	})
	t.Cleanup(setProgressKeepaliveIntervalForTest(time.Millisecond))
	t.Cleanup(setProgressThrottleForTest(0))
	old := shadowSpaceInterval
	shadowSpaceInterval = 0
	t.Cleanup(func() { shadowSpaceInterval = old })
	oldRetry := shadowLossRetry
	shadowLossRetry = 0
	t.Cleanup(func() { shadowLossRetry = oldRetry })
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
					VSSProvider: &storageVSSProvider{storage: answers.read, fakeVSSProvider: &fakeVSSProvider{session: &vss.VSSSession{
						ID: "set", ShadowPaths: map[string]string{volume: shadowRoot}, CreatedAt: time.Now().UTC(),
					}}},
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
		s.storage = answers.read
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
		loss vss.ShadowLoss
		want string // empty is the text without a cause
	}{
		{"the space ran out", gbytes(910), vss.ShadowLossUnknown, lost910},
		{"Windows says it ran out", gbytes(300), vss.ShadowLossLimit, limit300},
		{"Windows says the drive was busy", gbytes(910), vss.ShadowLossBusy, busy},
		{"something else", gbytes(300), vss.ShadowLossUnknown, ""},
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
					VSSProvider: &storageVSSProvider{storage: answers.read, loss: func(string, string, time.Time) (vss.ShadowLoss, error) { return tc.loss, nil }, fakeVSSProvider: &fakeVSSProvider{session: &vss.VSSSession{
						ID: "set", ShadowPaths: map[string]string{volume: shadowRoot}, CreatedAt: time.Now().UTC(),
					}}},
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
