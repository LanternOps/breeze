//go:build windows

package hwhealth

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// locateTool and holdTool are variables so that tests can run a program from
// a temporary folder.
var (
	locateTool = locateTrustedTool
	holdTool   = holdTrustedTool
)

func locateTrustedTool(place toolPlace) (string, error) {
	path, err := securefs.FindTrustedExecutable(place.dir, place.name)
	return path, toolError(err)
}

func holdTrustedTool(path string) (heldProgram, error) {
	exe, err := securefs.OpenTrustedExecutable(path)
	if err != nil {
		return heldProgram{}, toolError(err)
	}
	return heldProgram{path: exe.Path, env: toolEnvironment(exe.Path), release: func() { _ = exe.Close() }}, nil
}

func toolError(err error) error {
	switch {
	case errors.Is(err, securefs.ErrNotProtected):
		return fmt.Errorf("%w: %w", errToolRefused, err)
	case errors.Is(err, securefs.ErrNotInspected):
		return fmt.Errorf("%w: %w", errNotLookedAt, err)
	}
	return err
}

// toolEnvironment is the agent's environment with every folder that others can
// change taken out of PATH. A program looks for its libraries there last.
func toolEnvironment(tool string) []string {
	path := []string{filepath.Dir(tool)}
	for _, dir := range []func() (string, error){windows.GetSystemDirectory, windows.GetSystemWindowsDirectory} {
		if d, err := dir(); err == nil {
			path = append(path, d)
		}
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if !filepath.IsAbs(dir) {
			continue
		}
		if d, err := securefs.TrustedFolder(dir); err == nil {
			path = append(path, d)
		}
	}
	// The last entry for a name wins.
	return append(os.Environ(), "PATH="+strings.Join(path, string(os.PathListSeparator)))
}

// toolPlaces lists <name>.exe in the PATH folders and then in dirs. It does
// not use exec.LookPath, which stops at the first match in PATH, follows
// links, and also accepts batch files.
func toolPlaces(names, dirs []string) []toolPlace {
	places := []toolPlace{}
	exe := func(name string) string {
		if strings.EqualFold(filepath.Ext(name), ".exe") {
			return name
		}
		return name + ".exe"
	}
	for _, name := range names {
		for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
			if filepath.IsAbs(dir) {
				places = append(places, toolPlace{dir, exe(name), false})
			}
		}
	}
	for _, dir := range dirs {
		for _, name := range names {
			// C:\storcli and the like, which hold nothing but this tool.
			own := strings.HasPrefix(strings.ToLower(name), strings.ToLower(filepath.Base(dir)))
			places = append(places, toolPlace{dir, exe(name), own})
		}
	}
	return places
}
