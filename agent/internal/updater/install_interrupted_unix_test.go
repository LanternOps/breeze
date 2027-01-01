//go:build !windows

package updater

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The installed binary must be complete at every moment of an update: a device
// that loses power, or whose disk fills up, halfway through one has nothing
// else to start the agent from.

// Larger than a pipe's buffer, so a writer that got half of it through knows
// that the copy has started.
const interruptedBinarySize = 1 << 20

func testBinary(fill byte) []byte { return bytes.Repeat([]byte{fill}, interruptedBinarySize) }

func writeTestBinary(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0o755); err != nil {
		t.Fatal(err)
	}
}

func wantBinary(t *testing.T, path string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("no installed binary: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("installed binary is not the complete expected one: %d bytes of %d, starting %q, want %q",
			len(got), len(want), got[:min(1, len(got))], want[:1])
	}
}

// wantOnly checks that nothing but the named files is left in dir.
func wantOnly(t *testing.T, dir string, names ...string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{}
	for _, name := range names {
		want[name] = true
	}
	for _, e := range entries {
		if !want[e.Name()] {
			t.Errorf("left behind: %s", e.Name())
		}
	}
}

// The staged binary is a named pipe here, so the test can stop the copy
// halfway and look at what a power cut at that moment would leave.
func TestReplaceBinary_InstalledBinaryIsCompleteDuringTheCopy(t *testing.T) {
	stubStagedSignatureCheck(t, func(string) error { return nil })
	dir := t.TempDir()
	binaryPath := filepath.Join(dir, "breeze-agent")
	pipePath := filepath.Join(t.TempDir(), "staged")
	oldBinary, newBinary := testBinary('o'), testBinary('n')
	writeTestBinary(t, binaryPath, oldBinary)
	if err := syscall.Mkfifo(pipePath, 0o600); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() { done <- New(&Config{BinaryPath: binaryPath}).replaceBinary(pipePath) }()

	halfway := make(chan error, 1)
	pipe := make(chan *os.File, 1)
	go func() {
		w, err := os.OpenFile(pipePath, os.O_WRONLY, 0)
		if err != nil {
			halfway <- err
			return
		}
		pipe <- w
		_, err = w.Write(newBinary[:len(newBinary)/2])
		halfway <- err
	}()
	select {
	case err := <-halfway:
		if err != nil {
			t.Fatal(err)
		}
	case err := <-done:
		t.Fatalf("replaceBinary returned before the copy was halfway: %v", err)
	case <-time.After(20 * time.Second):
		t.Fatal("the copy never reached halfway")
	}

	wantBinary(t, binaryPath, oldBinary)

	w := <-pipe
	if _, err := w.Write(newBinary[len(newBinary)/2:]); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatalf("replaceBinary: %v", err)
	}
	wantBinary(t, binaryPath, newBinary)
	wantOnly(t, dir, "breeze-agent")
}

const (
	fullDiskOpEnv   = "UPDATER_FULL_DISK_OP"
	fullDiskDirEnv  = "UPDATER_FULL_DISK_DIR"
	fullDiskRefused = 3
)

// The child half of the full disk tests. A limit on file size makes the kernel
// refuse a write partway, as a full disk does. The limit holds for a whole
// process, so it cannot be set in the test's own.
func TestFullDiskHelper(t *testing.T) {
	op, dir := os.Getenv(fullDiskOpEnv), os.Getenv(fullDiskDirEnv)
	if op == "" {
		t.Skip("runs only as the child of a full disk test")
	}
	verifyStagedBinarySignature = func(string) error { return nil }
	limit := syscall.Rlimit{Cur: interruptedBinarySize / 2, Max: interruptedBinarySize / 2}
	if err := syscall.Setrlimit(syscall.RLIMIT_FSIZE, &limit); err != nil {
		t.Fatal(err)
	}
	u := New(&Config{BinaryPath: filepath.Join(dir, "breeze-agent"), BackupPath: filepath.Join(dir, "breeze-agent.backup")})
	var err error
	switch op {
	case "replace":
		err = u.replaceBinary(filepath.Join(dir, "staged"))
	case "rollback":
		err = u.Rollback()
	default:
		t.Fatalf("unknown operation %q", op)
	}
	if errors.Is(err, syscall.EFBIG) {
		os.Exit(fullDiskRefused)
	}
	t.Fatalf("%s = %v, want the write to be refused", op, err)
}

func TestInstalledBinarySurvivesAFullDisk(t *testing.T) {
	for _, op := range []string{"replace", "rollback"} {
		t.Run(op, func(t *testing.T) {
			dir := t.TempDir()
			installed := testBinary('i')
			writeTestBinary(t, filepath.Join(dir, "breeze-agent"), installed)
			writeTestBinary(t, filepath.Join(dir, "breeze-agent.backup"), testBinary('b'))
			writeTestBinary(t, filepath.Join(dir, "staged"), testBinary('n'))

			cmd := exec.Command(os.Args[0], "-test.run=^TestFullDiskHelper$")
			cmd.Env = append(os.Environ(), fullDiskOpEnv+"="+op, fullDiskDirEnv+"="+dir)
			out, err := cmd.CombinedOutput()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != fullDiskRefused {
				t.Fatal(fmt.Errorf("the child did not hit the full disk: %w\n%s", err, out))
			}

			wantBinary(t, filepath.Join(dir, "breeze-agent"), installed)
			wantOnly(t, dir, "breeze-agent", "breeze-agent.backup", "staged")
		})
	}
}

// A rename can reach the disk before the bytes of the file it renames. Unless
// those were flushed first, a power cut after the update leaves an empty or
// half-written binary under the installed name.
func TestInstalledBinaryIsFlushedBeforeItGoesLive(t *testing.T) {
	stubStagedSignatureCheck(t, func(string) error { return nil })
	for _, op := range []string{"replace", "rollback"} {
		t.Run(op, func(t *testing.T) {
			dir := t.TempDir()
			binaryPath := filepath.Join(dir, "breeze-agent")
			backupPath := filepath.Join(dir, "breeze-agent.backup")
			stagedPath := filepath.Join(dir, "staged")
			oldBinary, newBinary := testBinary('o'), testBinary('n')
			writeTestBinary(t, binaryPath, oldBinary)
			writeTestBinary(t, backupPath, newBinary)
			writeTestBinary(t, stagedPath, newBinary)

			prevSync, prevSyncDir := syncBinaryFn, syncInstallDirFn
			t.Cleanup(func() { syncBinaryFn, syncInstallDirFn = prevSync, prevSyncDir })
			var flushed os.FileInfo
			syncBinaryFn = func(f *os.File) error {
				wantBinary(t, binaryPath, oldBinary)
				var err error
				flushed, err = f.Stat()
				return err
			}
			// Losing the rename itself leaves the old binary, which is whole,
			// so a folder that cannot be flushed must not fail the update.
			folderFlushed := false
			syncInstallDirFn = func(path string) error {
				folderFlushed = true
				if path != binaryPath {
					t.Errorf("flushed the folder of %s, want that of %s", path, binaryPath)
				}
				wantBinary(t, binaryPath, newBinary)
				return syscall.EINVAL
			}

			u := New(&Config{BinaryPath: binaryPath, BackupPath: backupPath})
			var err error
			if op == "replace" {
				err = u.replaceBinary(stagedPath)
			} else {
				err = u.Rollback()
			}
			if err != nil {
				t.Fatal(err)
			}

			wantBinary(t, binaryPath, newBinary)
			installed, err := os.Stat(binaryPath)
			if err != nil {
				t.Fatal(err)
			}
			if flushed == nil || !os.SameFile(flushed, installed) || flushed.Size() != interruptedBinarySize {
				t.Error("the installed binary went live without all its bytes flushed")
			}
			if installed.Mode().Perm() != 0o755 {
				t.Errorf("installed binary has mode %o, want 755", installed.Mode().Perm())
			}
			if !folderFlushed {
				t.Error("the rename was not flushed")
			}
		})
	}
}

func TestBinaryThatCannotBeFlushedIsNotInstalled(t *testing.T) {
	stubStagedSignatureCheck(t, func(string) error { return nil })
	dir := t.TempDir()
	binaryPath, stagedPath := filepath.Join(dir, "breeze-agent"), filepath.Join(dir, "staged")
	oldBinary := testBinary('o')
	writeTestBinary(t, binaryPath, oldBinary)
	writeTestBinary(t, stagedPath, testBinary('n'))
	prevSync := syncBinaryFn
	t.Cleanup(func() { syncBinaryFn = prevSync })
	syncBinaryFn = func(*os.File) error { return syscall.EIO }

	if err := New(&Config{BinaryPath: binaryPath}).replaceBinary(stagedPath); !errors.Is(err, syscall.EIO) {
		t.Errorf("replaceBinary = %v, want %v", err, syscall.EIO)
	}
	wantBinary(t, binaryPath, oldBinary)
	wantOnly(t, dir, "breeze-agent", "staged")
}
