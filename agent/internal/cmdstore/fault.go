//go:build cmdstore_faults

package cmdstore

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
)

// This file is compiled only with the build tag cmdstore_faults, which only
// tests use. It gives them a hook at every step that touches the disk, to
// return a disk error there or to end the process there.

// FaultEnv is "<point>", "<point>@<part of the file name>" or
// "<point>@<part of the file name>#<n>": the process exits with FaultExitCode
// at the first or the nth such step. It reaches a re-executed test binary; tests
// in one process use SetFault.
const (
	FaultEnv      = "BREEZE_CMDSTORE_FAULT"
	FaultExitCode = 137
)

var faultHook atomic.Pointer[func(point, path string) error]

// SetFault installs hook, called with the name of each step and the file it is
// about to touch or has just touched. A non-nil error makes that step fail. A
// nil hook removes it.
func SetFault(hook func(point, path string) error) {
	if hook == nil {
		faultHook.Store(nil)
		return
	}
	faultHook.Store(&hook)
}

var exitMatches atomic.Int64

func exitHere(point, path string) bool {
	spec, count, _ := strings.Cut(os.Getenv(FaultEnv), "#")
	want, part, _ := strings.Cut(spec, "@")
	if want != point || !strings.Contains(filepath.Base(path), part) {
		return false
	}
	nth, err := strconv.ParseInt(count, 10, 64)
	return exitMatches.Add(1) == max(nth, 1) || (count != "" && err != nil)
}

func fault(point, path string) error {
	if exitHere(point, path) {
		os.Exit(FaultExitCode)
	}
	if hook := faultHook.Load(); hook != nil {
		return (*hook)(point, path)
	}
	return nil
}
