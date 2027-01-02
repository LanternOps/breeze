package backup

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

// Synthetic unchanged machine: only references, no source reads.
func TestAutoSliceScale(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("BREEZE_AUTO_SLICE_FILES"))
	if n == 0 {
		t.Skip()
	}
	at := time.Unix(1700000000, 0).UTC()
	name := func(i int) string {
		return fmt.Sprintf("Users/some.person/AppData/Local/Vendor/Product/%03d/%03d/file-%07d.dat", i/100000, i/1000%100, i)
	}
	const baseID = "snapshot-20261128T101500Z-ffffffffffffffffffffffff"
	store := newMockProvider()
	stage := privateStreamStage(t, t.TempDir())
	root := t.TempDir()
	probe := seedFixtureManager(&fuzzProvider{fakeIssuer: newFakeIssuer("x"), quota: -1}, root, stage, "j")
	identity := probe.runBackupIdentity()
	sd := func(i int) []byte { return fmt.Appendf(nil, "descriptor %d %0200d", i%64, i%64) }
	{
		var b bytes.Buffer
		w := bufio.NewWriter(&b)
		head := Snapshot{ID: baseID, Timestamp: at, BackupIdentity: identity, FormatVersion: 2}
		raw, _ := json.Marshal(head)
		// splice the file array
		before, after, ok := bytes.Cut(raw, []byte(`"files":null`))
		if !ok {
			t.Fatal("expected an empty file list")
		}
		_, _ = w.Write(before)
		_, _ = w.WriteString(`"files":[`)
		for k := range n {
			if k > 0 {
				_ = w.WriteByte(',')
			}
			e, _ := json.Marshal(SnapshotFile{SourcePath: filepath.Join(root, name(k)), BackupPath: "snapshots/" + baseID + "/files/path_0/" + name(k) + ".gz", Size: 100, ModTime: at, Checksum: digestBytes(nil).SHA256, Mode: 0644, ModeBits: 0644})
			_, _ = w.Write(e)
		}
		_, _ = w.WriteString("]")
		_, _ = w.Write(after)
		_ = w.Flush()
		store.files["snapshots/"+baseID+"/manifest.json"] = b.Bytes()
	}
	att := attestationOfStored(t, store, baseID)
	for run, auto := range []bool{false, true} {
		is := newFakeIssuer(fmt.Sprintf("snapshot-20261128T101500Z-%024x", run+1))
		is.backing = store
		p := fuzzPlanner{&fuzzProvider{fakeIssuer: is, quota: -1, until: time.Now().Add(24 * time.Hour)}}
		stage := privateStreamStage(t, t.TempDir())
		m := seedFixtureManager(p, root, stage, "job")
		base := baseID
		m.config.BaseSnapshotID, m.config.BaseAttestation = &base, att
		if auto {
			m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &SeedBlock{ProtocolVersion: 1, AutoSlice: true, Ordinal: 1, SliceKind: "reconcile", LayoutFingerprint: "layout", FilterFingerprint: "filter",
				SliceMaxSeconds: 28800, StopPublishSeconds: 900, LowWaterFraction: 0.1, ReserveSeconds: 7200, BaseSnapshotID: &base, BaseManifestSHA256: &att.ManifestSHA256}}
		}
		debug.FreeOSMemory()
		var before runtime.MemStats
		runtime.ReadMemStats(&before)
		var peakHeap, peakDisk atomic.Uint64
		stop, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			for {
				select {
				case <-stop:
					return
				case <-time.After(20 * time.Millisecond):
				}
				var ms runtime.MemStats
				runtime.ReadMemStats(&ms)
				peakHeap.Store(max(peakHeap.Load(), ms.HeapInuse))
				var size uint64
				_ = filepath.WalkDir(stage, func(_ string, d os.DirEntry, err error) error {
					if err == nil && !d.IsDir() {
						if info, err := d.Info(); err == nil {
							size += uint64(info.Size())
						}
					}
					return nil
				})
				peakDisk.Store(max(peakDisk.Load(), size))
			}
		}()

		start := time.Now()
		j, err := m.runWithPass(t.Context(), nil, &streamRun{consume: func(*BackupJob, error, ResultFileIndex) {}, source: func(w *walkSink) error {
			for k := range n {
				if err := w.add(backupFile{sourcePath: filepath.Join(root, name(k)), snapshotPath: "path_0/" + name(k), size: 100, modTime: at, mode: 0644, modeBits: 0644, sd: sd(k)}); err != nil {
					return err
				}
			}
			return nil
		}})
		took := time.Since(start)
		close(stop)
		<-done
		if err != nil {
			t.Fatal(err)
		}
		if j.ReferencedFiles != n || (auto && !j.SeedResult.Fit) {
			t.Fatalf("references %d, result %+v", j.ReferencedFiles, j.SeedResult)
		}
		t.Logf("auto=%t files=%d refs=%d took=%s peak heap +%d MiB, peak work disk %d MiB, fit=%t", auto, j.FilesBackedUp, j.ReferencedFiles, took.Round(time.Millisecond), (peakHeap.Load()-min(before.HeapInuse, peakHeap.Load()))>>20, peakDisk.Load()>>20, j.SeedResult != nil && j.SeedResult.Fit)
	}
}
