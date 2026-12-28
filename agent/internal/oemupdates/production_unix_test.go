//go:build !windows

package oemupdates

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/procident"
)

func TestProcExecReportsTheExitCode(t *testing.T) {
	res, err := procExec{}.Run(context.Background(), ExecSpec{Path: "/bin/sh", Args: []string{"-c", "exit 3"}})
	if err != nil || res.ExitCode != 3 {
		t.Fatalf("res=%+v err=%v", res, err)
	}
}

func TestProcExecKilledByContextReportsTheContext(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := procExec{}.Run(ctx, ExecSpec{Path: "/bin/sleep", Args: []string{"5"}})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the deadline", err)
	}
}

// A process that finished on its own keeps its exit code even when the
// context ended just after: its result is real.
func TestProcExecKeepsAnExitThatBeatTheContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	res, err := procExec{onExit: cancel}.Run(ctx, ExecSpec{Path: "/bin/sh", Args: []string{"-c", "exit 1"}})
	if err != nil || res.ExitCode != 1 {
		t.Fatalf("res=%+v err=%v", res, err)
	}
}

// stdout is kept for the lane to parse, bounded; stderr is still discarded.
func TestProcExecCapturesBoundedStdout(t *testing.T) {
	res, err := procExec{}.Run(context.Background(), ExecSpec{Path: "/bin/sh", Args: []string{"-c", "printf 'a\\r\\nb'; printf err >&2"}})
	if err != nil || string(res.Stdout) != "a\r\nb" || res.StdoutTruncated {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	res, err = procExec{stdoutLimit: 8}.Run(context.Background(), ExecSpec{Path: "/bin/sh", Args: []string{"-c", "printf 0123456789abcdef; exit 2"}})
	if err != nil || string(res.Stdout) != "01234567" || !res.StdoutTruncated || res.ExitCode != 2 {
		t.Fatalf("res=%+v err=%v", res, err)
	}
}

func TestProcExecRefusesAnEmptyPath(t *testing.T) {
	if _, err := (procExec{}).Run(context.Background(), ExecSpec{}); err == nil {
		t.Fatal("ran an empty path")
	}
}

// #14541 item 2: with StdoutFile the child writes the file itself, so a run
// the agent did not outlive still leaves its output; OnStart names the process.
func TestProcExecStdoutFileAndOnStart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "out.txt")
	if err := os.WriteFile(path, []byte("stale contents that must go"), 0o600); err != nil {
		t.Fatal(err)
	}
	var started procident.Ref
	res, err := procExec{}.Run(context.Background(), ExecSpec{
		Path: "/bin/sh", Args: []string{"-c", "printf 'done\\r\\n'; exit 1"},
		StdoutFile: path, OnStart: func(r procident.Ref) { started = r },
	})
	if err != nil || res.ExitCode != 1 || string(res.Stdout) != "done\r\n" || res.StdoutTruncated {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if on, _ := os.ReadFile(path); string(on) != "done\r\n" {
		t.Fatalf("file = %q", on)
	}
	if started.PID <= 0 || started.CreatedMs == 0 {
		t.Fatalf("OnStart got %+v", started)
	}
	if _, err := (procExec{}).Run(context.Background(), ExecSpec{Path: "/bin/sh", StdoutFile: "relative.txt"}); err == nil {
		t.Fatal("a relative stdout file was accepted")
	}
}
