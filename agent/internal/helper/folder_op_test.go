package helper

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func shortFolderWait(t *testing.T, wait time.Duration) {
	t.Helper()
	orig := folderOpWait
	folderOpWait = wait
	t.Cleanup(func() { folderOpWait = orig })
}

// holdFolder keeps an operation under way in dir until held is closed, and
// returns once the folder is busy.
func holdFolder(t *testing.T, dir string, held chan struct{}) {
	t.Helper()
	orig := folderOpWait
	folderOpWait = 20 * time.Millisecond
	defer func() { folderOpWait = orig }()
	t.Cleanup(func() {
		select {
		case <-held:
		default:
			close(held)
		}
	})
	if err := runInFolder(dir, func() error { <-held; return nil }); !errors.Is(err, errFolderBusy) {
		t.Fatalf("setup: %v", err)
	}
}

// waitFolderFree waits until no operation is under way in dir.
func waitFolderFree(t *testing.T, dir string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for runInFolder(dir, func() error { return nil }) != nil {
		if time.Now().After(deadline) {
			t.Fatal("folder still busy after its holder let go")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// An operation that cannot finish must cost the heartbeat one wait, not one per
// call, and must never run beside a later one in the same folder.
func TestRunInFolderIsBoundedAndSingle(t *testing.T) {
	shortFolderWait(t, 50*time.Millisecond)
	dir := t.TempDir()
	held := make(chan struct{})
	result := make(chan error, 1)
	go func() { result <- runInFolder(dir, func() error { <-held; return nil }) }()
	select {
	case err := <-result:
		if !errors.Is(err, errFolderBusy) {
			t.Fatalf("err = %v, want errFolderBusy", err)
		}
	case <-time.After(5 * time.Second):
		close(held)
		t.Fatal("waited for the holder")
	}

	start := time.Now()
	folderOpWait = time.Hour // a second wait would be noticed
	ran := false
	if err := runInFolder(dir+string(filepath.Separator), func() error { ran = true; return nil }); !errors.Is(err, errFolderBusy) || ran {
		t.Fatalf("second operation: ran=%v err=%v", ran, err)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("second operation waited %s", took)
	}
	if err := runInFolder(t.TempDir(), func() error { return nil }); err != nil {
		t.Fatalf("another folder is affected: %v", err)
	}

	close(held)
	waitFolderFree(t, dir)
}

func TestRunInFolderReturnsTheResult(t *testing.T) {
	want := errors.New("boom")
	dir := t.TempDir()
	for range 2 { // a failed operation frees the folder
		if err := runInFolder(dir, func() error { return want }); !errors.Is(err, want) {
			t.Fatalf("err = %v", err)
		}
	}
}

// Turning Assist off removes every session folder that can be removed; a busy
// one stays for the next heartbeat and is not deleted behind a later write.
func TestRemoveSessionFoldersSkipsABusyOne(t *testing.T) {
	sessions := filepath.Join(t.TempDir(), "sessions")
	for _, key := range []string{"1", "2"} {
		if err := os.MkdirAll(filepath.Join(sessions, key), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	held := make(chan struct{})
	holdFolder(t, filepath.Join(sessions, "1"), held)
	if err := removeSessionFolders(sessions); !errors.Is(err, errFolderBusy) {
		t.Fatalf("err = %v, want errFolderBusy", err)
	}
	if _, err := os.Stat(filepath.Join(sessions, "1")); err != nil {
		t.Fatalf("busy folder: %v", err)
	}
	if _, err := os.Stat(filepath.Join(sessions, "2")); !os.IsNotExist(err) {
		t.Fatalf("free folder not removed: %v", err)
	}

	close(held)
	waitFolderFree(t, filepath.Join(sessions, "1"))
	for range 2 { // and again when there is nothing left
		if err := removeSessionFolders(sessions); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(sessions); !os.IsNotExist(err) {
		t.Fatalf("sessions folder not removed: %v", err)
	}
}
