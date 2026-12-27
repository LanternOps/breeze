//go:build darwin || linux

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
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const fastRSSFiles = 50000

func rssSize(key string) int {
	if strings.HasSuffix(key, "0000") {
		return 4 << 20
	}
	return 1
}

type rssProvider struct {
	*scriptedDownloadProvider
	target string
	files  int
}

func (p rssProvider) DownloadContext(_ context.Context, key, dst string) error {
	return p.Download(key, dst)
}
func (p rssProvider) Download(key, dst string) error {
	if key != p.manifestKey {
		// Keep the fast run bounded on volumes with slow per-file syncs.
		// Both consumers still process the entire manifest and sample errors.
		index, _ := strconv.Atoi(strings.TrimPrefix(key, "f"))
		if strings.HasSuffix(key, "9") || (p.files == fastRSSFiles && index >= 5000 && index%100 != 0) {
			return os.ErrNotExist
		}
		return os.WriteFile(dst, make([]byte, rssSize(key)), 0600)
	}
	f, err := os.Create(dst)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(f)
	// bufio retains the first write error and returns it from Flush below.
	_, _ = fmt.Fprint(w, `{"id":"pilot","files":[`)
	for i := range p.files {
		if i > 0 {
			_ = w.WriteByte(',')
		}
		_, _ = fmt.Fprintf(w, `{"sourcePath":%q,"backupPath":"f%d","size":%d}`, filepath.Join(p.target, fmt.Sprintf("d%d/f%d", i/1000, i)), i, rssSize(fmt.Sprintf("f%d", i)))
	}
	_, _ = fmt.Fprint(w, "]}")
	err = w.Flush()
	if e := f.Close(); err == nil {
		err = e
	}
	return err
}

// Manual run from agent: BREEZE_RSS_LONG=1 GOTOOLCHAIN=go1.26.12 TZ=UTC ../scripts/dev/heavy -- go test -count=1 -timeout 40m -run '^TestRestoreConcurrentVerifyRSS$' ./internal/backup
func TestRestoreConcurrentVerifyRSS(t *testing.T) {
	if testing.Short() || os.Getenv("BREEZE_RSS_LONG") != "1" {
		t.Skip("large filesystem test")
	}
	runRestoreRSS(t, 300000, 128)
}

func TestRestoreConcurrentVerifyRSSFast(t *testing.T) { runRestoreRSS(t, fastRSSFiles, 96) }

// runForPeakRSS runs this test again in a child process and returns the most
// memory that process held, in bytes.
//
// On Linux the child says so itself. The Maxrss its parent gets is no use there:
// exec carries over the peak of the process that started the child, here the test
// binary with everything the tests before this one used.
func runForPeakRSS(t *testing.T, c *exec.Cmd) (int64, error) {
	report := filepath.Join(t.TempDir(), "peak")
	c.Env = append(os.Environ(), "BREEZE_RSS_CHILD="+report)
	c.Stdout = os.Stdout
	err := c.Run()
	if c.ProcessState == nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "linux" {
		return c.ProcessState.SysUsage().(*syscall.Rusage).Maxrss, err
	}
	data, readErr := os.ReadFile(report)
	if readErr != nil {
		t.Fatal(err, readErr)
	}
	peak, parseErr := strconv.ParseInt(string(data), 10, 64)
	if parseErr != nil {
		t.Fatal(err, parseErr)
	}
	return peak, err
}

// reportPeakRSS is the child's side of runForPeakRSS.
func reportPeakRSS(t *testing.T) {
	if runtime.GOOS != "linux" {
		return
	}
	status, err := os.ReadFile("/proc/self/status")
	if err != nil {
		t.Fatal(err)
	}
	for line := range strings.Lines(string(status)) {
		var kilobytes int64
		if n, _ := fmt.Sscanf(line, "VmHWM: %d kB", &kilobytes); n == 1 {
			if err := os.WriteFile(os.Getenv("BREEZE_RSS_CHILD"), []byte(strconv.FormatInt(kilobytes<<10, 10)), 0600); err != nil {
				t.Fatal(err)
			}
			return
		}
	}
	t.Fatal("no VmHWM in /proc/self/status")
}

func TestPeakRSSIsTheChildsOwn(t *testing.T) {
	if os.Getenv("BREEZE_RSS_CHILD") != "" {
		reportPeakRSS(t)
		return
	}
	const used = 256 << 20
	mine := make([]byte, used)
	for i := 0; i < len(mine); i += 4096 {
		mine[i] = 1
	}
	peak, err := runForPeakRSS(t, exec.CommandContext(t.Context(), os.Args[0], "-test.run=^"+t.Name()+"$"))
	runtime.KeepAlive(mine)
	if err != nil {
		t.Fatal(err)
	}
	if peak <= 0 || peak >= used {
		t.Fatalf("a child that does nothing used %d bytes at most, its parent %d", peak, used)
	}
}

func runRestoreRSS(t *testing.T, n int, limit int64) {
	if os.Getenv("BREEZE_RSS_CHILD") == "" {
		// Each successful install syncs a real file. A default ten-minute
		// test invocation can time out and strand the child on a slow volume.
		if deadline, ok := t.Deadline(); ok && n > fastRSSFiles && time.Until(deadline) < 30*time.Minute {
			t.Skip("large filesystem test: run with -timeout 40m")
		}
		c := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^"+t.Name()+"$")
		peak, err := runForPeakRSS(t, c)
		t.Logf("peak RSS %.1f MiB", float64(peak)/(1<<20))
		if err != nil {
			t.Fatal(err)
		}
		// Race instrumentation keeps its own allocation history and changes RSS.
		if build, ok := debug.ReadBuildInfo(); ok {
			for _, v := range build.Settings {
				if v.Key == "-race" && v.Value == "true" {
					return
				}
			}
		}
		if peak <= 0 || peak > limit<<20 {
			t.Fatal(peak)
		}
		return
	}
	defer reportPeakRSS(t)
	// The long run injects 60,000 expected errors. Keep their logs out of
	// the parent test output while retaining assertion failures.
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	log = slog.Default()
	want := n * 9 / 10
	if n == fastRSSFiles {
		want = 4500 + (n-5000)/100
	}
	cfg := RestoreConfig{WorkRoot: t.TempDir(), SnapshotID: "pilot", TargetPath: t.TempDir(), SampleFailedFiles: true}
	p := rssProvider{newScriptedDownloadProvider(t, "pilot", 1), cfg.TargetPath, n}
	var processed int64
	cfg.OnProgress = func(_ string, _, _ int64, _ string, _ int, _, bytes int64) { processed = bytes }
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
		dir := filepath.Join(cfg.TargetPath, cfg.TargetPath, fmt.Sprintf("d%d", i/1000))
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
		if e != nil || v.FilesFailed != n-want || v.FilesVerified != want {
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
	if e != nil || r.FilesRestored != want || r.FilesFailed != n-want || processed < 16<<20 || skipped != 4500 {
		t.Errorf("restore %v %.300v skipped %d bytes %d", e, r, skipped, processed)
	}
}
