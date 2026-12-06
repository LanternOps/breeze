//go:build linux

package helper

import (
	"strconv"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

type linuxEnumerator struct {
	detector sessionbroker.SessionDetector
}

// NewPlatformEnumerator returns the platform session enumerator.
func NewPlatformEnumerator() SessionEnumerator {
	return &linuxEnumerator{detector: sessionbroker.NewSessionDetector()}
}

func (e *linuxEnumerator) ActiveSessions() []SessionInfo {
	if e.detector == nil {
		return nil
	}
	detected, err := e.detector.ListSessions()
	if err != nil {
		return nil
	}

	sessions := make([]SessionInfo, 0, len(detected))
	seen := make(map[uint32]bool)
	for _, s := range detected {
		if s.UID == 0 || seen[s.UID] {
			continue
		}
		// Only the session in front of seat0 may run Assist: the broker picks
		// the consent prompt's renderer machine-wide off Windows, so a
		// switched-away user's Assist could answer another user's prompt.
		if s.State != "active" || s.Seat != "seat0" {
			continue
		}
		if s.Display == "" {
			continue
		}
		// Desktop admission refuses remote (xrdp) sessions, so listing one
		// would only produce a refused spawn on every tick.
		if s.IsRemote {
			continue
		}
		// A display-manager greeter has a display but no user to run Assist for.
		if s.Class != "" && s.Class != "user" {
			continue
		}
		seen[s.UID] = true
		sessions = append(sessions, SessionInfo{
			Key:      strconv.FormatUint(uint64(s.UID), 10),
			Username: s.Username,
			UID:      s.UID,
		})
	}
	return sessions
}
