package backup

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// TestVMLock_ExcludesASecondHolder runs in Windows CI (ci.yml names it): the
// per-VM lock of a Hyper-V checkpoint backup is exclusive, both inside this
// process and at the operating-system level, and free again once released.
func TestVMLock_ExcludesASecondHolder(t *testing.T) {
	path := filepath.Join(t.TempDir(), "backup", "hyperv-vm-0f0e0d0c-0b0a-0908-0706-050403020100.lock")

	release, err := AcquireFileLock(path)
	if err != nil {
		t.Fatalf("first AcquireFileLock: %v", err)
	}
	if _, err := AcquireFileLock(path); !errors.Is(err, ErrLockBusy) {
		t.Fatalf("second AcquireFileLock while held = %v, want ErrLockBusy", err)
	}

	// The operating-system lock holds against any other opener too, not only
	// against this process's own map of held paths.
	other, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		t.Fatalf("open the lock file a second time: %v", err)
	}
	if err := lockJournalFile(other); err == nil {
		_ = unlockJournalFile(other)
		_ = other.Close()
		t.Fatal("the lock file could be locked by a second opener while held")
	}
	_ = other.Close()

	release()
	release() // idempotent

	again, err := AcquireFileLock(path)
	if err != nil {
		t.Fatalf("AcquireFileLock after release: %v", err)
	}
	again()
}

func TestAcquireFileLock_CreatesPrivateParentDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data", "backup")
	release, err := AcquireFileLock(filepath.Join(dir, "x.lock"))
	if err != nil {
		t.Fatalf("AcquireFileLock: %v", err)
	}
	defer release()
	fi, err := os.Stat(dir)
	if err != nil || !fi.IsDir() {
		t.Fatalf("parent dir not created: %v", err)
	}
	if runtime.GOOS != "windows" {
		if perm := fi.Mode().Perm(); perm != 0o700 {
			t.Fatalf("parent dir mode = %o, want 0700", perm)
		}
	}
}

// TestAcquireFileLock_RefusesANonRegularFile runs in Windows CI (ci.yml
// names it): a non-regular file where the lock file belongs (a directory, a
// symlink) is refused and left in place, never removed, replaced or followed.
// A privileged helper must not delete whatever another principal planted.
func TestAcquireFileLock_RefusesANonRegularFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "x.lock")
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if release, err := AcquireFileLock(path); err == nil {
		release()
		t.Fatal("AcquireFileLock over a directory: want an error")
	} else if errors.Is(err, ErrLockBusy) {
		t.Fatalf("AcquireFileLock over a directory = %v; want a refusal, not ErrLockBusy", err)
	}
	if fi, err := os.Lstat(path); err != nil || !fi.IsDir() {
		t.Fatalf("the directory at the lock path was removed or replaced: %v %v", fi, err)
	}
	// The refusal released the process-local claim: a regular lock file at
	// the path can be taken afterwards.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	release, err := AcquireFileLock(path)
	if err != nil {
		t.Fatalf("AcquireFileLock after the directory was removed: %v", err)
	}
	release()

	if runtime.GOOS == "windows" {
		return // creating a symlink needs a privilege CI may not hold
	}
	target := filepath.Join(dir, "elsewhere")
	if err := os.WriteFile(target, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "y.lock")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if release, err := AcquireFileLock(link); err == nil {
		release()
		t.Fatal("AcquireFileLock over a symlink: want an error")
	}
	if fi, err := os.Lstat(link); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("the symlink was removed or replaced: %v %v", fi, err)
	}
	if b, _ := os.ReadFile(target); string(b) != "keep" {
		t.Fatalf("the symlink's target was touched: %q", b)
	}
}

// fileLockChildEnv tells a re-executed test binary to act as the lock holder
// of TestVMLock_ReleasedWhenTheHolderExits.
const fileLockChildEnv = "BREEZE_TEST_FILELOCK_CHILD_PATH"

// TestVMLock_ReleasedWhenTheHolderExits runs in Windows CI (ci.yml names it)
// and on every other OS: a helper that dies holding a VM's lock does not keep
// it. The child process (this test binary, re-executed) takes the lock and
// reports it; the parent proves the lock excludes it across processes; then
// the child exits WITHOUT releasing and the parent obtains the lock.
func TestVMLock_ReleasedWhenTheHolderExits(t *testing.T) {
	if path := os.Getenv(fileLockChildEnv); path != "" {
		if _, err := AcquireFileLock(path); err != nil {
			fmt.Println("lock failed:", err)
			os.Exit(3)
		}
		fmt.Println("locked")
		// Wait for the parent's go-ahead, then die holding the lock.
		_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
		os.Exit(0)
	}

	path := filepath.Join(t.TempDir(), "backup", "hyperv-vm-0f0e0d0c-0b0a-0908-0706-050403020100.lock")
	cmd := exec.Command(os.Args[0], "-test.run=^TestVMLock_ReleasedWhenTheHolderExits$")
	cmd.Env = append(os.Environ(), fileLockChildEnv+"="+path)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("start the lock-holding child: %v", err)
	}
	exited := false
	defer func() {
		if !exited {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()

	lines := make(chan string, 16)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			lines <- sc.Text()
		}
		close(lines)
	}()
	deadline := time.After(60 * time.Second)
	for locked := false; !locked; {
		select {
		case line, ok := <-lines:
			if !ok {
				t.Fatal("the child exited before reporting that it holds the lock")
			}
			if strings.HasPrefix(line, "lock failed") {
				t.Fatalf("child: %s", line)
			}
			locked = line == "locked"
		case <-deadline:
			t.Fatal("the child did not take the lock within 60 s")
		}
	}

	if _, err := AcquireFileLock(path); !errors.Is(err, ErrLockBusy) {
		t.Fatalf("AcquireFileLock while another process holds the lock = %v, want ErrLockBusy", err)
	}

	if _, err := io.WriteString(stdin, "exit\n"); err != nil {
		t.Fatalf("signal the child: %v", err)
	}
	_ = stdin.Close()
	go func() {
		for range lines {
		}
	}()
	if err := cmd.Wait(); err != nil {
		t.Fatalf("child exit: %v", err)
	}
	exited = true

	// The OS releases a dead process's lock; on Windows that can take a
	// moment after the process is gone.
	var lastErr error
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		release, err := AcquireFileLock(path)
		if err == nil {
			release()
			return
		}
		lastErr = err
	}
	t.Fatalf("lock still held after its holder exited: %v", lastErr)
}
