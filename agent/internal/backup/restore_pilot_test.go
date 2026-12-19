package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestPilotRestoreStallAndProgress(t *testing.T) {
	defer setDownloadTimeoutFloorForTest(100 * time.Millisecond)()
	p := newScriptedDownloadProvider(t, "pilot", 1)
	p.manifestChunks = 2
	p.manifestHookOnly = true
	phases := map[string]bool{}
	r, err := RestoreFromSnapshot(p, RestoreConfig{SnapshotID: "pilot", TargetPath: t.TempDir(), OnProgress: func(phase string, _, _ int64, _ string, _ int, _, _ int64) { phases[phase] = true }}, nil)
	if err != nil || r.FilesRestored != 1 || !phases["reading_manifest"] || !phases["downloading"] {
		t.Errorf("restore %v %v %v", r, err, phases)
	}
	p.objectErr = func(ctx context.Context, _ string) error {
		if ctx == nil {
			return errors.New("missing context")
		}
		<-ctx.Done()
		return ctx.Err()
	}
	_, _, err = downloadAndCheckStaged(context.Background(), p, SnapshotFile{BackupPath: "stalled"}, filepath.Join(t.TempDir(), "data"), nil)
	if !errors.Is(err, errDownloadStalled) {
		t.Errorf("stall = %v", err)
	}
}

type pilotProvider struct{ *scriptedDownloadProvider }

func (p pilotProvider) Download(key, dst string) error {
	if key != p.manifestKey {
		return p.scriptedDownloadProvider.Download(key, dst)
	}
	f, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err = io.WriteString(f, `{"files":[`); err != nil {
		return err
	}
	for i := range 500 {
		var b strings.Builder
		for j := range 1000 {
			fmt.Fprintf(&b, `{"kind":"dir","placeholder":true,"sourcePath":"existing%d"},`, i*1000+j)
		}
		chunk := b.String()
		if _, err = io.WriteString(f, chunk); err != nil {
			return err
		}
	}
	_, err = io.WriteString(f, string(p.manifest[strings.Index(string(p.manifest), `"files":[`)+9:]))
	return err
}
func (p pilotProvider) DownloadContext(_ context.Context, key, dst string) error {
	return p.Download(key, dst)
}
func TestPilotHeap(t *testing.T) {
	p := pilotProvider{newScriptedDownloadProvider(t, "pilot", 1)}
	dir := t.TempDir()
	info, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	done := make(chan struct{})
	peak := make(chan uint64)
	go func() {
		var high uint64
		var m runtime.MemStats
		for {
			runtime.ReadMemStats(&m)
			high = max(high, m.HeapAlloc)
			select {
			case <-done:
				peak <- high
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}()
	// Model existing placeholder directories without half a million OS
	// lookups. The trailing regular file is downloaded and installed on disk.
	lookups := 0
	r, e := restoreFromSnapshot(t.Context(), p, RestoreConfig{SnapshotID: "pilot", TargetPath: dir, AllowOverwriteOriginals: true}, nil, func(string, string) (os.FileInfo, error) { lookups++; return info, nil })
	v, err := VerifyIntegrity(p, "pilot")
	close(done)
	high := <-peak
	t.Logf("peak heap %.2f MiB", float64(high)/(1<<20))
	if lookups != 500000 || high > 128<<20 || e != nil || err != nil || r.FilesRestored != 500001 || v.FilesVerified != 1 || v.Status != "passed" {
		t.Fatalf("restore %d %v verify %v %v", r.FilesRestored, e, v, err)
	}
}

func TestPilotRepeatedFilesKeepsLastList(t *testing.T) {
	p := newScriptedDownloadProvider(t, "pilot", 1)
	p.manifest = append([]byte(`{"files":[{"sourcePath":"old","backupPath":"old"}],`), p.manifest[1:]...)
	r, err := RestoreFromSnapshot(p, RestoreConfig{SnapshotID: "pilot", TargetPath: t.TempDir()}, nil)
	if err != nil || r.FilesRestored != 1 || r.FilesFailed != 0 {
		t.Errorf("restore %+v %v", r, err)
	}
	v, err := VerifyIntegrity(p, "pilot")
	if err != nil || v.FilesVerified != 1 || v.FilesFailed != 0 {
		t.Errorf("verify %+v %v", v, err)
	}
}

func TestRestoreStalledObjectContinuesWithNextFile(t *testing.T) {
	defer setDownloadTimeoutFloorForTest(150 * time.Millisecond)()
	p := newScriptedDownloadProvider(t, "pilot", 2, 0)
	r, err := RestoreFromSnapshot(p, RestoreConfig{SnapshotID: "pilot", TargetPath: t.TempDir()}, nil)
	if err != nil || r.FilesFailed != 1 || r.FilesRestored != 1 || !strings.Contains(strings.Join(r.Warnings, " "), "No data arrived") {
		t.Fatalf("restore %+v %v", r, err)
	}
}

func TestRestoreSpoolReportsWriteFailureBeforeInstall(t *testing.T) {
	dir := t.TempDir()
	s := entrySpool{dir: dir}
	defer s.close()
	for range restoreBatch {
		s.add(&SnapshotFile{SourcePath: "x"})
	}
	if s.err != nil {
		t.Fatal(s.err)
	}
	if err := s.f.Close(); err != nil {
		t.Fatal(err)
	}
	s.add(&SnapshotFile{SourcePath: "y"})
	if err := s.replay(func([]SnapshotFile) error { t.Fatal("incomplete spool replayed"); return nil }); err == nil || !strings.Contains(err.Error(), "free space") {
		t.Fatalf("spool error %v", err)
	}
}
