// Package agentfile opens files the agent wrote for itself and later acts on
// with its own rights (rollback state, journal, backups), and bounds the
// copies it keeps of such files after refusing them.
//
// A file qualifies only when it is a regular file, not a link (the final
// component is never followed), has exactly one name, is owned by the
// account the agent runs as, and no other account may change it: on Unix no
// write for every account; on Windows an access list, on the file and on the
// folder that holds it, that lets only the agent's account, SYSTEM,
// Administrators and TrustedInstaller write, delete, rename or change it. Every check is made on the handle Open returns,
// so the bytes read are those of the file that was checked.
package agentfile

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/logging"
)

// ErrRefused is returned (wrapped) for a file that exists but does not
// qualify. Callers set such a file aside instead of acting on it.
var ErrRefused = errors.New("not a regular file with one name owned by the agent's account")

func refuse(path, format string, args ...any) error {
	return fmt.Errorf("%w: %s: %s", ErrRefused, path, fmt.Sprintf(format, args...))
}

// Open opens path for reading when it qualifies (see the package comment).
// A missing file returns an error matching os.IsNotExist; a file that does
// not qualify returns an error wrapping ErrRefused. The caller closes the
// returned file.
func Open(path string) (*os.File, os.FileInfo, error) {
	f, info, err := openChecked(path)
	if err != nil {
		return nil, nil, err
	}
	if simulatedForeign(path) {
		_ = f.Close()
		return nil, nil, refuse(path, "owned by another account")
	}
	return f, info, nil
}

// ReadFile reads a qualifying file through Open.
func ReadFile(path string) ([]byte, error) {
	f, _, err := Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return io.ReadAll(f)
}

// SetAsideKeep is how many set-aside copies of one file are kept: the newest
// three. Older ones are removed each time another is set aside, so a file
// written again and again cannot fill the disk.
const SetAsideKeep = 3

// SetAsideSuffix separates a file's name from the time it was set aside.
const SetAsideSuffix = ".rejected-"

// SetAsideTimeLayout is the UTC time the agent writes at the end of a
// set-aside name; name order is time order.
const SetAsideTimeLayout = "20060102T150405.000000000Z"

// IsSetAsideTime reports whether s is exactly a time the agent writes with
// SetAsideTimeLayout. Pruning counts and removes only names that end in one,
// so an entry with the set-aside prefix and any other ending (a copy someone
// named by hand) is never taken for one of the agent's.
func IsSetAsideTime(s string) bool {
	at, err := time.Parse(SetAsideTimeLayout, s)
	return err == nil && at.Format(SetAsideTimeLayout) == s
}

// OlderThanNewest returns the names in names that sort before the newest
// keep of them. Set-aside names end in a UTC time written so that name order
// is time order.
func OlderThanNewest(names []string, keep int) []string {
	sorted := append([]string(nil), names...)
	sort.Strings(sorted)
	if len(sorted) <= keep {
		return nil
	}
	return sorted[:len(sorted)-keep]
}

// PruneSetAside removes all but the newest SetAsideKeep files named
// <path>.rejected-<time> that the agent itself set aside. An entry counts
// only when <time> is exactly one the agent writes (IsSetAsideTime) and it
// passes the same check as Open (the agent's own regular file with one name,
// and on Windows one no other account may change); each is checked again on
// the handle used to remove it. Any other entry with the set-aside prefix
// (another ending, another account's file, a link, a folder) is neither
// removed, nor followed, nor counted toward the copies kept, and is reported
// in one line per pass.
func PruneSetAside(path string) error {
	dir, base := filepath.Split(path)
	if dir == "" {
		dir = "."
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var own, left []string
	var firstErr error
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), base+SetAsideSuffix) {
			continue
		}
		if !IsSetAsideTime(e.Name()[len(base+SetAsideSuffix):]) {
			left = append(left, e.Name())
			continue
		}
		// A folder, link or other non-regular entry is never the agent's
		// copy. Tell it apart here: on Windows a folder cannot be opened as a
		// file, so Open fails with a plain access error, not ErrRefused.
		if !e.Type().IsRegular() {
			left = append(left, e.Name())
			continue
		}
		f, _, err := Open(filepath.Join(dir, e.Name()))
		switch {
		case err == nil:
			_ = f.Close()
			own = append(own, e.Name())
		case errors.Is(err, ErrRefused):
			left = append(left, e.Name())
		case !os.IsNotExist(err) && firstErr == nil:
			firstErr = err
		}
	}
	if len(left) > 0 {
		warn("Left entries with the set-aside name that the agent did not make; they are not removed", "folder", dir, "entries", strings.Join(left, ", "))
	}
	for _, name := range OlderThanNewest(own, SetAsideKeep) {
		if err := removeOwn(filepath.Join(dir, name)); err != nil && firstErr == nil && !os.IsNotExist(err) {
			firstErr = err
		}
	}
	return firstErr
}

// removeOwn removes path only when it passes the same check as Open, made on
// the handle used to remove it where the platform allows (Windows).
func removeOwn(path string) error {
	if simulatedForeign(path) {
		return refuse(path, "owned by another account")
	}
	return removeChecked(path)
}

// warn reports entries pruning leaves; a seam for tests.
var warn = logging.L("agentfile").Warn

var (
	foreignMu sync.Mutex
	foreign   map[string]int
)

// SimulateForeignOwnerForTesting makes Open treat the file at path as owned
// by another account until restore is called. Tests use it because they run
// as the account that owns every file they write. Production code never
// calls it.
func SimulateForeignOwnerForTesting(path string) (restore func()) {
	key := foreignKey(path)
	foreignMu.Lock()
	if foreign == nil {
		foreign = map[string]int{}
	}
	foreign[key]++
	foreignMu.Unlock()
	return func() {
		foreignMu.Lock()
		defer foreignMu.Unlock()
		if foreign[key]--; foreign[key] <= 0 {
			delete(foreign, key)
		}
	}
}

func simulatedForeign(path string) bool {
	foreignMu.Lock()
	defer foreignMu.Unlock()
	if len(foreign) == 0 {
		return false
	}
	return foreign[foreignKey(path)] > 0
}

func foreignKey(path string) string {
	if abs, err := filepath.Abs(path); err == nil {
		return abs
	}
	return filepath.Clean(path)
}
