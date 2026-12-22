//go:build !windows

package agentfile

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestOpenAcceptsOnlyTheAgentsOwnRegularFile: a regular file with one name,
// owned by this process's account, opens; a link, a second name, a folder, a
// special file or a file another account owns is refused; a missing file is
// reported as missing.
func TestOpenAcceptsOnlyTheAgentsOwnRegularFile(t *testing.T) {
	cases := map[string]struct {
		arrange func(t *testing.T, path, dir string)
		refused bool
		missing bool
	}{
		"own regular file": {arrange: func(t *testing.T, path, _ string) { write(t, path, "own") }},
		"missing":          {arrange: func(*testing.T, string, string) {}, missing: true},
		"link to own file": {arrange: func(t *testing.T, path, dir string) {
			target := filepath.Join(dir, "target")
			write(t, target, "own")
			if err := os.Symlink(target, path); err != nil {
				t.Fatal(err)
			}
		}, refused: true},
		"second name": {arrange: func(t *testing.T, path, dir string) {
			write(t, path, "own")
			if err := os.Link(path, filepath.Join(dir, "other name")); err != nil {
				t.Fatal(err)
			}
		}, refused: true},
		"folder": {arrange: func(t *testing.T, path, _ string) {
			if err := os.Mkdir(path, 0o700); err != nil {
				t.Fatal(err)
			}
		}, refused: true},
		"special file": {arrange: func(t *testing.T, path, _ string) {
			if err := syscall.Mkfifo(path, 0o600); err != nil {
				t.Skipf("mkfifo: %v", err)
			}
		}, refused: true},
		"owned by another account": {arrange: func(t *testing.T, path, _ string) {
			write(t, path, "own")
			t.Cleanup(SimulateForeignOwnerForTesting(path))
		}, refused: true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "file")
			tc.arrange(t, path, dir)
			f, _, err := Open(path)
			if f != nil {
				defer func() { _ = f.Close() }()
			}
			switch {
			case tc.missing:
				if !os.IsNotExist(err) {
					t.Fatalf("Open = %v, want not-exist", err)
				}
			case tc.refused:
				if !errors.Is(err, ErrRefused) {
					t.Fatalf("Open = %v, want a refusal", err)
				}
			default:
				if err != nil {
					t.Fatalf("Open refused the agent's own file: %v", err)
				}
			}
		})
	}
}

// TestCheckStatRefusesAnotherOwner exercises the owner and name-count rule
// itself, which tests cannot reach through real files (they own them all).
func TestCheckStatRefusesAnotherOwner(t *testing.T) {
	agent := uint32(os.Geteuid())
	own := &syscall.Stat_t{Uid: agent}
	own.Nlink = 1
	if err := checkStat("own", own, agent); err != nil {
		t.Fatalf("own file refused: %v", err)
	}
	other := &syscall.Stat_t{Uid: agent + 1}
	other.Nlink = 1
	if err := checkStat("other", other, agent); !errors.Is(err, ErrRefused) {
		t.Fatalf("file of uid %d accepted for uid %d: %v", agent+1, agent, err)
	}
	linked := &syscall.Stat_t{Uid: agent}
	linked.Nlink = 2
	if err := checkStat("linked", linked, agent); !errors.Is(err, ErrRefused) {
		t.Fatalf("file with two names accepted: %v", err)
	}
}

// TestOpenReadsTheFileItChecked: once Open returns, replacing the path does
// not change what the handle reads.
func TestOpenReadsTheFileItChecked(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "file")
	write(t, path, "checked")
	f, _, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	replacement := filepath.Join(dir, "replacement")
	write(t, replacement, "other bytes")
	if err := os.Rename(replacement, path); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "checked" {
		t.Fatalf("handle read %q, want the checked file", got)
	}
}

// TestPruneSetAsideKeepsTheNewest: only the newest SetAsideKeep set-aside
// copies of a file stay; other files, and folders with a matching name, are
// left alone.
func TestPruneSetAsideKeepsTheNewest(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	names := []string{"20200101T000000.000000000Z", "20200102T000000.000000000Z", "20200103T000000.000000000Z", "20200104T000000.000000000Z", "20200105T000000.000000000Z"}
	for _, n := range names {
		write(t, path+SetAsideSuffix+n, n)
	}
	write(t, filepath.Join(dir, "state.json.other"), "other")
	if err := os.Mkdir(path+SetAsideSuffix+"20190101T000000.000000000Z", 0o700); err != nil {
		t.Fatal(err)
	}
	if err := PruneSetAside(path); err != nil {
		t.Fatal(err)
	}
	for i, n := range names {
		_, err := os.Lstat(path + SetAsideSuffix + n)
		if kept := i >= len(names)-SetAsideKeep; kept != (err == nil) {
			t.Errorf("%s kept=%v, want %v", n, err == nil, kept)
		}
	}
	for _, n := range []string{"state.json.other", "state.json" + SetAsideSuffix + "20190101T000000.000000000Z"} {
		if _, err := os.Lstat(filepath.Join(dir, n)); err != nil {
			t.Errorf("%s removed: %v", n, err)
		}
	}
}
