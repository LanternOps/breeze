package collectors

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"github.com/shirou/gopsutil/v3/host"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

const (
	sessionTypeFileName = "session_types.json"

	// windowsDisplay is what the Windows detector sets on every session.
	windowsDisplay = "windows"

	// bootTimeToleranceSeconds allows for the clock being set between two
	// agent starts: the boot time is computed from the clock and the uptime.
	bootTimeToleranceSeconds = 120
)

// sessionTypeMemory keeps the type under which each open Windows session was
// first reported.
//
// The API joins a reported session with its stored row by user, type and
// session id, so another type for the same session ends its row and starts a
// second one. Windows does change its answer while a session lasts: the
// protocol of an RDP session reads as "console" once its client disconnects.
// So the first answer stands until the session is gone, also across an agent
// restart (the file).
//
// Agents without this memory sent "console" for every Windows session. No
// usable file means that such an agent may have reported the open sessions,
// so they stay "console".
//
// Not safe for concurrent use: only the collector's own goroutine uses it.
type sessionTypeMemory struct {
	// path and bootTime are replaced in tests; nil means the real ones.
	path     func() string
	bootTime func() (uint64, error)

	loaded bool
	// adopt: the next list holds sessions an older agent may have reported.
	adopt bool
	boot  uint64
	types map[string]string
	// saved and savedBoot are what the file holds, to write it only when
	// that changes. saveFailed: the failure is in the log already.
	saved      map[string]string
	savedBoot  uint64
	saveFailed bool
	// gone holds the sessions that were missing from the last list or logged
	// out. They are kept until another list is without them: the logout event
	// can come after that list, and a session can be missing from one list.
	gone map[string]bool
}

type sessionTypeFile struct {
	BootTime uint64            `json:"bootTime"`
	Types    map[string]string `json:"types"`
}

func sessionTypeKey(username, sessionID string) string {
	return strings.ToLower(username) + "::" + sessionID
}

func (m *sessionTypeMemory) filePath() string {
	if m.path != nil {
		return m.path()
	}
	return filepath.Join(config.GetDataDir(), sessionTypeFileName)
}

func (m *sessionTypeMemory) load() {
	if m.loaded {
		return
	}
	m.loaded = true
	m.types = map[string]string{}
	m.gone = map[string]bool{}

	if err := m.readBootTime(); err != nil {
		slog.Warn("boot time unknown, open sessions are reported as console", "error", err.Error())
	}

	stored, err := readSessionTypeFile(m.filePath())
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			slog.Warn("session type state unusable, open sessions are reported as console", "error", err.Error())
		}
		m.adopt = true
		return
	}
	if m.boot == 0 {
		m.adopt = true
		return
	}
	// Windows hands out session ids anew after a boot.
	if sameBootTime(stored.BootTime, m.boot) {
		maps.Copy(m.types, stored.Types)
		m.saved = maps.Clone(m.types)
		m.savedBoot = stored.BootTime
	}
}

// readBootTime is repeated with every list: a corrected clock moves the boot
// time, and the file must hold the one that the next start will read.
func (m *sessionTypeMemory) readBootTime() error {
	read := m.bootTime
	if read == nil {
		read = host.BootTime
	}
	boot, err := read()
	if err == nil {
		m.boot = boot
	}
	return err
}

func sameBootTime(a, b uint64) bool {
	return max(a, b)-min(a, b) <= bootTimeToleranceSeconds
}

func readSessionTypeFile(path string) (sessionTypeFile, error) {
	var stored sessionTypeFile
	data, err := os.ReadFile(path)
	if err != nil {
		return stored, err
	}
	if err := json.Unmarshal(data, &stored); err != nil {
		return stored, fmt.Errorf("decode: %w", err)
	}
	for _, sessionType := range stored.Types {
		if sessionType != "console" && sessionType != "rdp" {
			return stored, fmt.Errorf("unknown session type %q", sessionType)
		}
	}
	return stored, nil
}

// resolve returns the type of each listed session, by its index.
func (m *sessionTypeMemory) resolve(sessions []sessionbroker.DetectedSession) []string {
	resolved := make([]string, len(sessions))
	windows := false
	listed := make(map[string]sessionbroker.DetectedSession, len(sessions))
	for i, detected := range sessions {
		resolved[i] = inferSessionType(detected)
		if detected.Display != windowsDisplay {
			continue
		}
		windows = true
		m.load()
		listed[detected.Session] = detected
		if strings.TrimSpace(detected.Username) == "" {
			continue
		}
		key := sessionTypeKey(detected.Username, detected.Session)
		if known, ok := m.types[key]; ok {
			resolved[i] = known
			continue
		}
		if m.adopt {
			resolved[i] = "console"
		}
		m.types[key] = resolved[i]
	}
	// Windows always lists its services session; anything else has no memory.
	if !windows && !m.loaded {
		return resolved
	}
	m.adopt = false
	_ = m.readBootTime() // keeps the last one when it cannot be read

	for key := range m.types {
		id := key[strings.LastIndex(key, "::")+2:]
		detected, present := listed[id]
		if present && (detected.UsernameUnknown || sessionTypeKey(detected.Username, id) == key) {
			delete(m.gone, key)
			continue
		}
		if m.gone[key] {
			delete(m.types, key)
			delete(m.gone, key)
			continue
		}
		m.gone[key] = true
	}
	m.save()
	return resolved
}

// eventType returns the type for a session event. The watcher's events carry
// no protocol, so a Windows login is looked up in the session list.
func (m *sessionTypeMemory) eventType(event sessionbroker.SessionEvent, detector sessionbroker.SessionDetector) string {
	key := sessionTypeKey(event.Username, event.Session)
	if known, ok := m.types[key]; ok {
		if event.Type == sessionbroker.SessionLogout {
			m.gone[key] = true
		}
		return known
	}
	sessionType := inferSessionTypeFromEvent(event)
	if event.Type != sessionbroker.SessionLogin || event.Display != windowsDisplay {
		return sessionType
	}
	m.load()
	if m.adopt {
		// No list has been read since the update, so this can be a session
		// that the older agent reported.
		m.types[key] = "console"
		return "console"
	}
	if sessions, err := detector.ListSessions(); err == nil {
		for _, detected := range sessions {
			if detected.Session == event.Session {
				sessionType = inferSessionType(detected)
				break
			}
		}
	}
	m.types[key] = sessionType
	m.save()
	return sessionType
}

// save writes the file when its content would change. A failure costs only
// the memory across a restart, and the next list tries again.
func (m *sessionTypeMemory) save() {
	// Without a boot time the next start could not tell whose ids these are.
	if m.boot == 0 || (m.saved != nil && maps.Equal(m.saved, m.types) && !bootTimeMoved(m.savedBoot, m.boot)) {
		return
	}
	if err := writeSessionTypeFile(m.filePath(), sessionTypeFile{BootTime: m.boot, Types: m.types}); err != nil {
		if !m.saveFailed {
			slog.Warn("session type state not saved", "error", err.Error())
		}
		m.saveFailed = true
		return
	}
	m.saved = maps.Clone(m.types)
	m.savedBoot = m.boot
	m.saveFailed = false
}

// bootTimeMoved reports half the tolerance, so that the file is written again
// before the next start would take it for one of another boot.
func bootTimeMoved(a, b uint64) bool {
	return max(a, b)-min(a, b) > bootTimeToleranceSeconds/2
}

func writeSessionTypeFile(path string, stored sessionTypeFile) error {
	data, err := json.Marshal(stored)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
