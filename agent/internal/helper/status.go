package helper

import (
	"fmt"
	"path/filepath"
	"regexp"
	"time"

	"go.yaml.in/yaml/v3"
)

// Status represents the helper_status.yaml file written by the Breeze Helper app.
type Status struct {
	Version      string    `yaml:"version"`
	ChatActive   bool      `yaml:"chat_active"`
	LastActivity time.Time `yaml:"last_activity"`
	PID          int       `yaml:"pid"`
}

// idleTimeout is how long since last activity before we consider the helper idle
// even if chat_active is still true (covers crashes/hangs).
const idleTimeout = 5 * time.Minute

// chatting reports whether the file says a chat is active and was written
// within idleTimeout of now. The session's user writes the file, so a time far
// in the future counts as no chat rather than one that never ends.
func (s *Status) chatting() bool {
	age := time.Since(s.LastActivity)
	return s.ChatActive && age <= idleTimeout && age >= -idleTimeout
}

// statusVersion bounds what is accepted as a version: it can reach the log and
// the server when the installed binary's own version cannot be read.
var statusVersion = regexp.MustCompile(`\A[0-9A-Za-z.+-]{1,64}\z`)

// ReadStatus reads and parses the helper_status.yaml file.
func ReadStatus(configPath string) (*Status, error) {
	statusPath := statusPathFrom(configPath)
	data, err := readUntrustedFile(statusPath)
	if err != nil {
		return nil, fmt.Errorf("read helper status: %w", err)
	}
	var s Status
	if err := yaml.Unmarshal(data, &s); err != nil {
		return nil, fmt.Errorf("parse helper status: %w", err)
	}
	if !statusVersion.MatchString(s.Version) {
		s.Version = ""
	}
	return &s, nil
}

// IsIdle returns true if the helper is not actively chatting.
// Returns true (idle) when:
//   - Status file doesn't exist or can't be read
//   - chat_active is false
//   - last_activity is more than idleTimeout away from now
//   - PID in file doesn't match a running process
func IsIdle(configPath string) bool {
	status, err := ReadStatus(configPath)
	if err != nil {
		return true // can't read = treat as idle
	}

	// No chat, or a stale one (crash/hang recovery)
	if !status.chatting() {
		return true
	}

	// Check if the PID is still alive
	if status.PID > 0 && !processExists(status.PID) {
		return true
	}

	return false
}

// statusPathFrom derives the status file path from the config path.
// e.g., /Library/Application Support/Breeze/helper_config.yaml -> helper_status.yaml
func statusPathFrom(configPath string) string {
	dir := filepath.Dir(configPath)
	return filepath.Join(dir, "helper_status.yaml")
}
