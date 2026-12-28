package collectors

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"

	"github.com/breeze-rmm/agent/internal/atomicrename"
)

// SoftwareScopeUser marks a program installed for one user of the device. Machine-wide
// programs carry no scope. The report never says which user (#15396).
const SoftwareScopeUser = "user"

// maxSoftwarePerUser limits one user's entries. A report with too many entries is refused as a
// whole, so one user's registry must not be able to fill it.
const maxSoftwarePerUser = 500

// errUserHiveNotLoaded means the user signed out: Windows unloaded the hive.
var errUserHiveNotLoaded = errors.New("user hive is not loaded")

// userSIDPattern matches people: local and domain accounts (S-1-5-21-…) and Entra accounts
// (S-1-12-1-…). It leaves out the service accounts, .DEFAULT and the _Classes hives.
var userSIDPattern = regexp.MustCompile(`^S-1-(?:5-21|12-1)(?:-\d+)+$`)

// userSoftwareSource reads what is installed for each user: their own programs or Store apps.
type userSoftwareSource struct {
	scope         string // SoftwareScopeUser or SoftwareScopeStore
	loadedHives   func() ([]string, error)
	readHive      func(sid string) ([]SoftwareItem, error)
	profileExists func(sid string) (bool, error)
	// cachePath keeps the last known programs of each user across agent restarts, because the
	// hive of a signed-out user cannot be read. The file stays on the device.
	cachePath string
}

// userSoftwareMu serializes the cache: several callers build their own collector.
var userSoftwareMu sync.Mutex

// collect lists the programs of every user with a profile on the device: from the hive while
// the user is signed in, else as last seen. A user whose hive or profile cannot be read keeps
// the last known programs too, so a damaged hive neither hides that user's programs nor stops
// the report of the others. Only the list of hives and the cache can fail the source: without
// them nobody's programs are known.
func (s userSoftwareSource) collect() ([]SoftwareItem, error) {
	userSoftwareMu.Lock()
	defer userSoftwareMu.Unlock()

	hives, err := s.loadedHives()
	if err != nil {
		return nil, fmt.Errorf("list user hives: %w", err)
	}
	known, err := s.loadCache()
	if err != nil {
		return nil, fmt.Errorf("read the last known per-user software: %w", err)
	}
	users := make(map[string][]SoftwareItem, len(known))
	for _, sid := range hives {
		if !userSIDPattern.MatchString(sid) {
			continue
		}
		items, err := s.readHive(sid)
		if errors.Is(err, errUserHiveNotLoaded) {
			continue // signed out since the listing: the last known entries are used below
		}
		if err != nil {
			// No SID in the log: it is shipped to the server.
			slog.Warn("cannot read one user's software, using the last known list", "known", len(known[sid]), "error", err.Error())
			continue
		}
		users[sid] = s.observedItems(items)
	}
	for sid, items := range known {
		if _, read := users[sid]; read {
			continue
		}
		exists, err := s.profileExists(sid)
		if err != nil {
			slog.Warn("cannot look up a user profile, keeping its last known software", "error", err.Error())
		}
		if exists || err != nil {
			users[sid] = items
		}
	}
	s.saveCache(users)

	sids := make([]string, 0, len(users))
	for sid := range users {
		sids = append(sids, sid)
	}
	slices.Sort(sids) // a stable order, so an unchanged device reports the same list
	var all []SoftwareItem
	for _, sid := range sids {
		all = append(all, users[sid]...)
	}
	return all, nil
}

// observedItems marks the items and drops both paths: they name the user's profile folder.
func (s userSoftwareSource) observedItems(items []SoftwareItem) []SoftwareItem {
	if len(items) > maxSoftwarePerUser {
		slog.Warn("one user has too many software entries, the rest is left out", "entries", len(items), "limit", maxSoftwarePerUser)
		items = items[:maxSoftwarePerUser]
	}
	out := make([]SoftwareItem, 0, len(items))
	for _, item := range items {
		item.Scope = s.scope
		item.InstallLocation = ""
		item.UninstallString = ""
		out = append(out, item)
	}
	return out
}

// loadCache returns an error if the file is there but cannot be read: going on without it would
// overwrite it and make the programs of signed-out users look uninstalled. A file that is read
// but holds no valid list is lost already, so that one starts empty.
func (s userSoftwareSource) loadCache() (map[string][]SoftwareItem, error) {
	users := map[string][]SoftwareItem{}
	data, err := os.ReadFile(s.cachePath)
	if errors.Is(err, os.ErrNotExist) {
		return users, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &users); err != nil {
		slog.Warn("the last known per-user software is damaged; signed-out users are listed after their next sign-in", "error", err.Error())
		return map[string][]SoftwareItem{}, nil
	}
	for sid, items := range users {
		if !userSIDPattern.MatchString(sid) {
			delete(users, sid)
			continue
		}
		users[sid] = s.observedItems(items)
	}
	return users, nil
}

// fitUserSoftware shortens the per-user list so that the report stays below its limit: a report
// that reaches it is refused as a whole, with the machine-wide programs in it.
func fitUserSoftware(items []SoftwareItem, machineWide []softwareSourceResult) []SoftwareItem {
	room := collectorResultLimit - 1
	for _, source := range machineWide {
		room -= len(source.Items)
	}
	room = max(room, 0)
	if len(items) <= room {
		return items
	}
	slog.Warn("too many per-user software entries for one report, the rest is left out", "entries", len(items), "limit", room)
	return items[:room]
}

func (s userSoftwareSource) saveCache(users map[string][]SoftwareItem) {
	data, err := json.Marshal(users)
	if err == nil {
		if old, readErr := os.ReadFile(s.cachePath); readErr == nil && string(old) == string(data) {
			return
		}
		tmp := s.cachePath + ".tmp"
		if err = os.MkdirAll(filepath.Dir(s.cachePath), 0o700); err == nil {
			if err = os.WriteFile(tmp, data, 0o600); err == nil {
				err = atomicrename.Replace(tmp, s.cachePath)
			}
		}
	}
	if err != nil {
		slog.Warn("cannot save the last known per-user software", "error", err.Error())
	}
}
