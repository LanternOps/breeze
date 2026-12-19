//go:build (darwin || linux) && !race

package backup

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

const rssFiles = 300000

type rssProvider struct{ *scriptedDownloadProvider }

func (p rssProvider) DownloadContext(_ context.Context, key, dst string) error {
	return p.Download(key, dst)
}
func (p rssProvider) Download(key, dst string) error {
	if key != p.manifestKey {
		if strings.HasSuffix(key, "9") {
			return os.ErrNotExist
		}
		return os.WriteFile(dst, []byte("x"), 0600)
	}
	f, err := os.Create(dst)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(f)
	fmt.Fprint(w, `{"id":"pilot","files":[`)
	for i := range rssFiles {
		if i > 0 {
			w.WriteByte(',')
		}
		fmt.Fprintf(w, `{"sourcePath":"d%d/f%d","backupPath":"f%d","size":1}`, i/1000, i, i)
	}
	fmt.Fprint(w, "]}")
	err = w.Flush()
	if e := f.Close(); err == nil {
		err = e
	}
	return err
}

// Race instrumentation keeps its own allocation history and changes RSS.
func TestRestoreConcurrentVerifyRSS(t *testing.T) {
	if testing.Short() {
		t.Skip("large filesystem test")
	}
	if os.Getenv("BREEZE_RSS_CHILD") == "" {
		// Each successful install syncs a real file. A default ten-minute
		// test invocation can time out and strand the child on a slow volume.
		if deadline, ok := t.Deadline(); ok && time.Until(deadline) < 30*time.Minute {
			t.Skip("large filesystem test: run with -timeout 40m")
		}
		c := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestRestoreConcurrentVerifyRSS$")
		c.Env = append(os.Environ(), "BREEZE_RSS_CHILD=1")
		c.Stdout = os.Stdout
		err := c.Run()
		if c.ProcessState == nil {
			t.Fatal(err)
		}
		peak := c.ProcessState.SysUsage().(*syscall.Rusage).Maxrss
		if runtime.GOOS == "linux" {
			peak *= 1024
		}
		t.Logf("peak RSS %.1f MiB", float64(peak)/(1<<20))
		if err != nil {
			t.Fatal(err)
		}
		if peak <= 0 || peak > 256<<20 {
			t.Fatal(peak)
		}
		return
	}
	// The child injects 60,000 expected errors. Keep their logs out of
	// the parent test output while retaining assertion failures.
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	p := rssProvider{newScriptedDownloadProvider(t, "pilot", 1)}
	cfg := RestoreConfig{WorkRoot: t.TempDir(), SnapshotID: "pilot", TargetPath: t.TempDir(), SampleFailedFiles: true}
	root, _, err := prepareRestoreWorkRoot(cfg.WorkRoot)
	if err != nil {
		t.Fatal(err)
	}
	stage, err := restoreStagingDir(cfg, root)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(stage, 0700); err != nil {
		t.Fatal(err)
	}
	tracker := openResumeTracker(stage, "pilot")
	for i := range 5000 {
		if i%10 == 9 {
			continue
		}
		dir := filepath.Join(cfg.TargetPath, fmt.Sprintf("d%d", i/1000))
		if i%1000 == 0 {
			if err = os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
		}
		k := fmt.Sprintf("f%d", i)
		if err = os.WriteFile(filepath.Join(dir, k), []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
		tracker.markCompleted(k, 1)
	}
	tracker.close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		v, e := VerifyIntegrityWithOptions(t.Context(), p, "pilot", VerifyOptions{WorkRoot: cfg.WorkRoot})
		if e != nil || v.FilesFailed != rssFiles/10 || v.FilesVerified != rssFiles*9/10 {
			t.Errorf("verify %v %.300v", e, v)
		}
	}()
	skipped := 0
	r, e := RestoreFromSnapshot(p, cfg, func(_ string, _, _ int64, msg string) {
		if strings.HasPrefix(msg, "skipped (resumed)") {
			skipped++
		}
	})
	<-done
	if e != nil || r.FilesRestored != rssFiles*9/10 || r.FilesFailed != rssFiles/10 || skipped != 4500 {
		t.Errorf("restore %v %.300v skipped %d", e, r, skipped)
	}
}
