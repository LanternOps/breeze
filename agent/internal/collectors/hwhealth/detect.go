package hwhealth

import (
	"errors"
	"io/fs"
	"log/slog"
	"sync"
	"time"
)

// toolPlace is one name in one place that may hold a tool.
type toolPlace struct {
	dir, name string
	own       bool // dir is made for this tool alone
}

// errNotLookedAt marks a place that was left alone because it could not be
// looked into safely, and errToolRefused a tool that others could change.
var (
	errNotLookedAt = errors.New("not looked at")
	errToolRefused = errors.New("tool refused")
)

// lookupTool finds a vendor tool by name: PATH first, then the well-known
// folders, then extraDirs. The agent runs what it finds with its own rights,
// so locateTool also checks the program. One that does not qualify is skipped,
// and the next is tried.
func lookupTool(names []string, extraDirs []string) Availability {
	return selectTool(toolPlaces(names, append(append([]string{}, wellKnownDirs(names)...), extraDirs...)), locateTool)
}

// selectTool returns the first place where locate finds a usable tool. When
// tools were found and none was usable, Refused says why the first was not.
func selectTool(places []toolPlace, locate func(toolPlace) (string, error)) Availability {
	result := Availability{}
	for _, place := range places {
		path, err := locate(place)
		if err == nil {
			return Availability{Path: path, Available: true}
		}
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		// Every tool is looked for in PATH and in most listed folders, so one of
		// those that was left alone does not mean that this tool is there.
		if !place.own && errors.Is(err, errNotLookedAt) {
			if _, logged := leftAlone.LoadOrStore(place.dir, true); !logged {
				slog.Warn("folder not searched for hardware tools", "folder", place.dir, "reason", err)
			}
			continue
		}
		if result.Refused == "" {
			result.Refused = "tool skipped: " + err.Error()
		}
		// A program that is only busy may be usable a moment later.
		result.retry = result.retry || !errors.Is(err, errToolRefused) && !errors.Is(err, errNotLookedAt)
	}
	return result
}

// leftAlone holds the folders that were already logged as not searched.
var leftAlone sync.Map

type detection struct {
	mu      sync.Mutex
	checked time.Time
	value   Availability
}

func (d *detection) get(now time.Time, probe func() Availability) Availability {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.checked.IsZero() || now.Sub(d.checked) >= time.Hour {
		d.value = probe()
		d.checked = now
		if d.value.retry {
			d.checked = time.Time{}
		}
	}
	return d.value
}

func broadcomSuperseded(available map[Kind]Availability) map[Kind]Kind {
	suppressed := map[Kind]Kind{}
	winner := Kind("")
	family := []Kind{"storcli", "perccli", "megacli"}
	for _, kind := range family {
		if available[kind].Available {
			winner = kind
			break
		}
	}
	if winner == "" {
		return suppressed
	}
	found := false
	for _, kind := range family {
		if kind == winner {
			found = true
			continue
		}
		if (found && available[kind].Available) || available[kind].Refused != "" {
			suppressed[kind] = winner
		}
	}
	if available["omreport"].Available || available["omreport"].Refused != "" {
		suppressed["omreport"] = winner
	}
	return suppressed
}
