package backup

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type slowObject struct {
	*scriptedDownloadProvider
	data []byte
}

func (p slowObject) DownloadContext(ctx context.Context, key, file string) error {
	f, err := os.Create(file)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(providers.DownloadProgressWriter(ctx, f), io.LimitReader(bytes.NewReader(p.data), int64(len(p.data))))
	return err
}

func TestRestoreSlowPasses(t *testing.T) {
	data := make([]byte, 512*1024)
	p := slowObject{newScriptedDownloadProvider(t, "slow", 1), data}
	target := t.TempDir()
	stage := filepath.Join(t.TempDir(), "stage")
	file := SnapshotFile{BackupPath: "object", SourcePath: "source", Size: int64(len(data)), Checksum: integrity.DigestBytes(data)}
	const idle = 200 * time.Millisecond
	const delay = 20 * time.Millisecond
	durations := map[string]time.Duration{}
	totals := map[string]int64{}
	last := time.Now()
	ctx := context.WithValue(context.Background(), restoreByteProgress{}, func(phase string, n int64) {
		// Pace each read, simulating a disk slower than the idle window per pass.
		time.Sleep(delay)
		durations[phase] += delay
		if elapsed := time.Since(last); elapsed > idle {
			t.Errorf("%s idle %v", phase, elapsed)
		}
		last = time.Now()
		totals[phase] += n
	})
	if _, _, err := downloadAndCheckStaged(ctx, p, file, stage, nil); err != nil {
		t.Fatal(err)
	}
	c := contentRestorer{secDescs: &restoreSecurity{}, targetBase: target, result: &RestoreResult{}, resume: openResumeTracker(t.TempDir(), "slow")}
	defer c.resume.close()
	c.finish(ctx, 0, &contentSlot{file: file, relativeTarget: "source", stagingFile: stage})
	if c.result.FilesRestored != 1 {
		t.Fatal(c.result)
	}
	for _, phase := range []string{"downloading", "checking", "installing"} {
		if durations[phase] <= idle {
			t.Errorf("%s finished within one idle window", phase)
		}
		if totals[phase] != file.Size {
			t.Errorf("%s reported %d of %d", phase, totals[phase], file.Size)
		}
	}
	durations["checking"] = 0
	c.integrity = &integrity.Expectation{Mode: integrity.ModeAttested}
	c.finish(ctx, 1, &contentSlot{file: file, relativeTarget: "source", resumed: true})
	if totals["checking"] != file.Size*2 || durations["checking"] <= idle {
		t.Error("resume hash progress missing")
	}
}

func TestRestoreBlockedProgress(t *testing.T) {
	p := newScriptedDownloadProvider(t, "blocked", 2)
	blocked, other := make(chan struct{}), make(chan struct{})
	p.objectErr = func(ctx context.Context, key string) error {
		if filepath.Base(key) == "f000.txt" {
			_, err := providers.DownloadProgressWriter(ctx, io.Discard).Write([]byte{1})
			return err
		}
		select {
		case <-blocked:
		case <-time.After(3 * time.Second):
			t.Error("first worker did not report progress")
			return context.DeadlineExceeded
		}
		_, err := providers.DownloadProgressWriter(ctx, io.Discard).Write([]byte{2})
		close(other)
		return err
	}
	cfg := RestoreConfig{SnapshotID: "blocked", TargetPath: t.TempDir(), OnProgress: func(phase string, _, _ int64, _ string, _ int, _, _ int64) {
		if phase == "downloading" {
			select {
			case <-blocked:
				return
			default:
				close(blocked)
			}
			select {
			case <-other:
			case <-time.After(time.Second):
				t.Error("blocked progress held the other worker")
			}
		}
	}}
	if _, err := RestoreFromSnapshot(p, cfg, nil); err != nil {
		t.Fatal(err)
	}
}
