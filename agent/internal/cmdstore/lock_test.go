package cmdstore

import (
	"bufio"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestHolderProcess is the other process of the lock tests. It opens the store
// and accepts every id it reads, until it is killed.
func TestHolderProcess(t *testing.T) {
	root := os.Getenv("CMDSTORE_HOLDER_ROOT")
	if root == "" {
		t.Skip("runs only as the child of a lock test")
	}
	s, _, err := Open(root, testAgent, Options{})
	must(t, err)
	fmt.Println("open")
	for in := bufio.NewScanner(os.Stdin); in.Scan(); {
		accept(t, s, in.Text(), "x")
		fmt.Println("accepted")
	}
}

type holder struct {
	cmd *exec.Cmd
	in  io.WriteCloser
	out *bufio.Reader
}

func startHolder(t *testing.T, root string) *holder {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestHolderProcess$")
	cmd.Env = append(os.Environ(), "CMDSTORE_HOLDER_ROOT="+root)
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	must(t, err)
	out, err := cmd.StdoutPipe()
	must(t, err)
	must(t, cmd.Start())
	h := &holder{cmd: cmd, in: in, out: bufio.NewReader(out)}
	t.Cleanup(h.kill)
	h.expect(t, "open")
	return h
}

func (h *holder) expect(t *testing.T, want string) {
	t.Helper()
	if line, err := h.out.ReadString('\n'); err != nil || strings.TrimSpace(line) != want {
		t.Fatalf("the other process said %q, %v; want %q", line, err, want)
	}
}

func (h *holder) accept(t *testing.T, id string) {
	t.Helper()
	_, err := io.WriteString(h.in, id+"\n")
	must(t, err)
	h.expect(t, "accepted")
}

func (h *holder) kill() {
	_ = h.cmd.Process.Kill()
	_ = h.cmd.Wait()
}

// waitForRelease returns once the lock of a process that died is free. Windows
// may release it a moment late.
func waitForRelease(t *testing.T, root string) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		var s Store
		err := s.takeLock(root)
		if err == nil {
			must(t, s.release())
			return
		}
		if !errors.Is(err, ErrInUse) || time.Now().After(deadline) {
			t.Fatalf("lock of a dead process: %v", err)
		}
	}
}

// diskState describes every file under root. The lock file's bytes are left
// out, because Windows does not let another process read them, and so are the
// times, which Windows updates late for a file another process has open.
func diskState(t *testing.T, root string) map[string]string {
	t.Helper()
	state := map[string]string{}
	must(t, filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		var content []byte
		if info.Mode().IsRegular() && !strings.HasSuffix(path, ".lock") {
			if content, err = os.ReadFile(path); err != nil {
				return err
			}
		}
		state[path] = fmt.Sprintf("%v %x", info.Mode(), sha256.Sum256(content))
		return nil
	}))
	return state
}

// Two processes on one store would each delete the log the other appends to,
// so the second one gets no store and leaves the first one's alone.
func TestSecondProcessGetsNoStoreAndChangesNothing(t *testing.T) {
	root := t.TempDir()
	other := startHolder(t, root)
	before, after := newID(), newID()
	other.accept(t, before)

	state := diskState(t, root)
	for range 2 {
		s, _, err := Open(root, testAgent, Options{})
		if err == nil {
			_ = s.Close()
		}
		if !errors.Is(err, ErrNoDurableStore) || !errors.Is(err, ErrInUse) {
			t.Errorf("Open of a store another process uses = %v, want ErrNoDurableStore and ErrInUse", err)
		}
	}
	if !maps.Equal(state, diskState(t, root)) {
		t.Error("a refused Open changed the disk")
	}

	other.accept(t, after)
	other.kill()
	waitForRelease(t, root)
	s, report := mustOpen(t, root, testAgent, Options{})
	if report != (OpenReport{}) {
		t.Fatalf("report = %+v", report)
	}
	wantState(t, s, before, StateAccepted)
	wantState(t, s, after, StateAccepted)
}

// The lock is not inside the store directory, which a damaged store takes away.
func TestLockIsHeldFromOpenToClose(t *testing.T) {
	root, c := filepath.Join(t.TempDir(), "not", "there", "yet"), newClocks()
	refused := func() {
		t.Helper()
		if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrInUse) {
			t.Fatalf("second Open = %v, want ErrInUse", err)
		}
	}
	s, _ := mustOpen(t, root, testAgent, c.options())
	refused()
	must(t, s.Close())
	must(t, os.WriteFile(filepath.Join(root, dirName, headerName), []byte("x"), 0o600))
	s, report := mustOpen(t, root, testAgent, c.options())
	if !report.DamagedMovedAside {
		t.Fatalf("report = %+v", report)
	}
	refused()
	accept(t, s, newID(), "x")
	must(t, s.Close())
	mustOpen(t, root, testAgent, c.options())
}

func TestInUse(t *testing.T) {
	root := t.TempDir()
	if InUse(root) {
		t.Fatal("no store is in use")
	}
	s, _ := mustOpen(t, root, testAgent, Options{})
	for range 2 { // asking does not take it away either
		if !InUse(root) {
			t.Fatal("an open store does not count as in use")
		}
	}
	must(t, s.Close())
	if InUse(root) {
		t.Fatal("a closed store counts as in use")
	}
	mustOpen(t, root, testAgent, Options{}) // asking left nothing locked

	// A lock that cannot be tried says nothing about the other process.
	odd := t.TempDir()
	must(t, os.Mkdir(filepath.Join(odd, lockName), 0o700))
	if !InUse(odd) {
		t.Fatal("a lock that cannot be tried counts as free")
	}
}

func TestFailedOpenReleasesTheLock(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	path := filepath.Join(root, dirName)
	must(t, os.WriteFile(path, nil, 0o600))
	if _, _, err := Open(root, testAgent, c.options()); !errors.Is(err, ErrNoDurableStore) || errors.Is(err, ErrInUse) {
		t.Fatalf("Open = %v, want ErrNoDurableStore", err)
	}
	must(t, os.Remove(path))
	mustOpen(t, root, testAgent, c.options())
}

func TestLockThatIsNotAFileMeansNoStore(t *testing.T) {
	root := t.TempDir()
	must(t, os.Mkdir(filepath.Join(root, lockName), 0o700))
	if _, _, err := Open(root, testAgent, newClocks().options()); !errors.Is(err, ErrNoDurableStore) {
		t.Fatalf("Open = %v, want ErrNoDurableStore", err)
	}
	if _, err := os.Lstat(filepath.Join(root, dirName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Open without the lock made a store: %v", err)
	}
}
