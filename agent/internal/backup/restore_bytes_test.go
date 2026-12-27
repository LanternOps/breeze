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
	defer func() { _ = f.Close() }()
	_, err = io.Copy(providers.DownloadProgressWriter(ctx, f), io.LimitReader(bytes.NewReader(p.data), int64(len(p.data))))
	return err
}

func TestRestoreSlowPasses(t *testing.T) {
	data := make([]byte, 512*1024)
	p := slowObject{newScriptedDownloadProvider(t, "slow", 1), data}
	target := t.TempDir()
	stage := filepath.Join(t.TempDir(), "stage")
	file := SnapshotFile{BackupPath: "object", SourcePath: "source", Size: int64(len(data)), Checksum: integrity.DigestBytes(data)}
	// On a disk that reads slowly a pass takes longer than the server waits for
	// a sign of life, so each pass has to report small steps and not only its
	// end. Counting bytes instead of time keeps a busy machine out of it.
	const step = 64 * 1024
	totals := map[string]int64{}
	ctx := context.WithValue(context.Background(), restoreByteProgress{}, func(phase string, n int64) {
		// Installing is a rename, there is nothing to report before its end.
		if n > step && phase != "installing" {
			t.Errorf("%s reported %d bytes at once", phase, n)
		}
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
		if totals[phase] != file.Size {
			t.Errorf("%s reported %d of %d", phase, totals[phase], file.Size)
		}
	}
	c.integrity = &integrity.Expectation{Mode: integrity.ModeAttested}
	c.finish(ctx, 1, &contentSlot{file: file, relativeTarget: "source", resumed: true})
	if totals["checking"] != file.Size*2 {
		t.Errorf("checking a resumed file reported %d of %d", totals["checking"]-file.Size, file.Size)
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

type observedCopy struct {
	io.Writer
	fast bool
}

func (w *observedCopy) ReadFrom(r io.Reader) (int64, error) {
	if l, ok := r.(*io.LimitedReader); ok {
		_, w.fast = l.R.(*os.File)
	}
	return io.Copy(io.Discard, r)
}
func TestInstallCopyProgress(t *testing.T) {
	f, err := os.CreateTemp(t.TempDir(), "source")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	if err = f.Truncate(65 << 20); err != nil {
		t.Fatal(err)
	}
	var chunks []int64
	w := &observedCopy{Writer: io.Discard}
	_, err = io.Copy(w, restoreProgressReader{f, "installing", func(_ string, n int64) { chunks = append(chunks, n) }})
	if err != nil || !w.fast || len(chunks) != 2 || chunks[0] != 64<<20 || chunks[1] != 1<<20 {
		t.Fatalf("fast=%v chunks=%d err=%v", w.fast, len(chunks), err)
	}
}
