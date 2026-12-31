//go:build windows

package hwhealth

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/securefs"
)

func copySelf(t *testing.T, to string) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	in, err := os.Open(self)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = in.Close() }()
	out, err := os.Create(to)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, in); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
}

func icacls(t *testing.T, args ...string) {
	t.Helper()
	if out, err := exec.Command("icacls", args...).CombinedOutput(); err != nil {
		t.Fatalf("icacls %v: %v %s", args, err, out)
	}
}

// The whole way, with nothing replaced: a real program in a folder its user
// can change is found but neither used nor started, and one under Program
// Files is.
func TestWindowsToolLocationDecides(t *testing.T) {
	const name = "breeze-hwhealth-location-fixture"
	args := []string{"-test.run=TestRunnerChild", "--", "hw-child", "exit"}
	ctx := context.Background()

	open := t.TempDir()
	copySelf(t, filepath.Join(open, name+".exe"))
	got := lookupTool([]string{name}, []string{open})
	if got.Available || got.Refused == "" {
		t.Fatalf("a tool in a user's folder must be refused: %+v", got)
	}
	if r, err := runTool(ctx, 10*time.Second, filepath.Join(open, name+".exe"), args...); !errors.Is(err, securefs.ErrNotProtected) || len(r.Stdout) != 0 {
		t.Fatalf("a tool in a user's folder must not start: %+v %v", r, err)
	}

	protected := protectedDir(t)
	copySelf(t, filepath.Join(protected, name+".exe"))
	protect(t, protected)
	// The unprotected copy comes first in PATH and must not hide the good one.
	t.Setenv("PATH", open+string(os.PathListSeparator)+os.Getenv("PATH"))
	got = lookupTool([]string{name}, []string{protected})
	if !got.Available || !strings.EqualFold(got.Path, filepath.Join(protected, name+".exe")) {
		t.Fatalf("the tool under Program Files must be used: %+v", got)
	}
	r, err := runTool(ctx, 30*time.Second, got.Path, args...)
	if err != nil || r.ExitCode != 8 || !strings.Contains(string(r.Stdout), "smart_status") {
		t.Fatalf("the tool under Program Files must start: %+v %v", r, err)
	}
}

func TestWindowsBatchFilesAreNotTools(t *testing.T) {
	dir := t.TempDir()
	const name = "breeze-hwhealth-batch-fixture"
	for _, ext := range []string{".cmd", ".bat"} {
		if err := os.WriteFile(filepath.Join(dir, name+ext), []byte("@echo off"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if got := lookupTool([]string{name, name + ".cmd"}, []string{dir}); got != (Availability{}) {
		t.Fatalf("found %+v", got)
	}
}

// Every built-in folder is under Program Files or is one of the vendors' own
// drive-root defaults, which are searched only for their own tool.
func TestWindowsWellKnownDirs(t *testing.T) {
	inRoot := func(names ...string) []string {
		found := []string{}
		for _, dir := range wellKnownDirs(names) {
			inProgramFiles := false
			for _, key := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
				base := os.Getenv(key)
				inProgramFiles = inProgramFiles || base != "" && strings.HasPrefix(dir, base+`\`)
			}
			if !inProgramFiles {
				found = append(found, dir)
			}
		}
		return found
	}
	for _, tc := range []struct{ names, want []string }{
		{[]string{"storcli64", "storcli"}, []string{`C:\storcli`}},
		{[]string{"perccli64", "perccli"}, []string{`C:\perccli`}},
		{[]string{"MegaCli64", "MegaCli", "megacli"}, []string{`C:\MegaCli`}},
		{[]string{"smartctl"}, []string{}},
		{[]string{"ssacli", "hpssacli", "hpacucli"}, []string{}},
	} {
		if got := inRoot(tc.names...); !slices.Equal(got, tc.want) {
			t.Errorf("%v: %v, want %v", tc.names, got, tc.want)
		}
	}
}

// protectedDir is a folder under Program Files that only administrators can
// change. Whoever runs the test may own what it creates, so call protect again
// after adding to it.
func protectedDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp(os.Getenv("ProgramFiles"), "breeze-hwhealth-test-")
	if err != nil {
		if os.Getenv("CI") == "" && errors.Is(err, os.ErrPermission) {
			t.Skip("needs an administrator")
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	icacls(t, dir, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F")
	protect(t, dir)
	return dir
}

func protect(t *testing.T, dir string) {
	t.Helper()
	icacls(t, dir, "/setowner", "*S-1-5-32-544", "/T")
}

// A tool gets a PATH without the folders that others can change.
func TestWindowsToolEnvironment(t *testing.T) {
	const name = "breeze-hwhealth-environment-fixture.exe"
	open, suite, tool := t.TempDir(), protectedDir(t), protectedDir(t)
	copySelf(t, filepath.Join(tool, name))
	protect(t, tool)
	t.Setenv("PATH", strings.Join([]string{open, "relative", suite, os.Getenv("PATH")}, ";"))
	t.Setenv("BREEZE_HWHEALTH_KEPT", "kept")
	r, err := runTool(context.Background(), 30*time.Second, filepath.Join(tool, name), "-test.run=TestRunnerChild", "--", "hw-child", "env")
	if err != nil {
		t.Fatal(err)
	}
	path, rest, _ := strings.Cut(strings.TrimPrefix(string(r.Stdout), "PATH="), "\n")
	folders := strings.Split(strings.ToLower(path), ";")
	if folders[0] != strings.ToLower(tool) || !slices.Contains(folders, strings.ToLower(suite)) {
		t.Errorf("PATH must hold the tool's folder and protected ones: %s", path)
	}
	if slices.Contains(folders, strings.ToLower(open)) || slices.Contains(folders, "relative") {
		t.Errorf("PATH must not hold a folder that others can change: %s", path)
	}
	if !strings.Contains(rest, "KEPT=kept") {
		t.Errorf("the rest of the environment is lost: %s", rest)
	}
}

func TestWindowsToolErrors(t *testing.T) {
	for _, tc := range []struct{ err, want, not error }{
		{fmt.Errorf("x: %w", securefs.ErrNotProtected), errToolRefused, errNotLookedAt},
		{fmt.Errorf("x: %w", securefs.ErrNotInspected), errNotLookedAt, errToolRefused},
	} {
		if got := toolError(tc.err); !errors.Is(got, tc.want) || errors.Is(got, tc.not) || !errors.Is(got, tc.err) {
			t.Errorf("%v became %v", tc.err, got)
		}
	}
	if busy := errors.New("busy"); toolError(busy) != busy || toolError(nil) != nil {
		t.Error("other errors must stay as they are")
	}
}

func TestWindowsPowerShellIsStartedFromSystem32(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	if !filepath.IsAbs(systemPowerShell) {
		t.Fatalf("%q is not a full path", systemPowerShell)
	}
	r, err := runPowerShell(context.Background(), 60*time.Second, "'started'")
	if err != nil || !strings.Contains(string(r.Stdout), "started") {
		t.Fatalf("%+v %v", r, err)
	}
}
