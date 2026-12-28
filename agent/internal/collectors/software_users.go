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
// the user is signed in, else as last seen. Any unreadable hive fails the whole source, so
// that user's programs do not look uninstalled.
func (s userSoftwareSource) collect() ([]SoftwareItem, error) {
	userSoftwareMu.Lock()
	defer userSoftwareMu.Unlock()

	hives, err := s.loadedHives()
	if err != nil {
		return nil, fmt.Errorf("list user hives: %w", err)
	}
	known := s.loadCache()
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
			return nil, fmt.Errorf("read a user hive: %w", err)
		}
		users[sid] = s.observedItems(items)
	}
	for sid, items := range known {
		if _, read := users[sid]; read {
			continue
		}
		exists, err := s.profileExists(sid)
		if err != nil {
			return nil, fmt.Errorf("look up a user profile: %w", err)
		}
		if exists {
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
	out := make([]SoftwareItem, 0, len(items))
	for _, item := range items {
		item.Scope = s.scope
		item.InstallLocation = ""
		item.UninstallString = ""
		out = append(out, item)
	}
	return out
}

func (s userSoftwareSource) loadCache() map[string][]SoftwareItem {
	users := map[string][]SoftwareItem{}
	data, err := os.ReadFile(s.cachePath)
	if errors.Is(err, os.ErrNotExist) {
		return users
	}
	if err == nil {
		err = json.Unmarshal(data, &users)
	}
	if err != nil {
		slog.Warn("cannot read the last known per-user software; signed-out users are listed after their next sign-in", "error", err.Error())
		return map[string][]SoftwareItem{}
	}
	for sid, items := range users {
		if !userSIDPattern.MatchString(sid) {
			delete(users, sid)
			continue
		}
		users[sid] = s.observedItems(items)
	}
	return users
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
