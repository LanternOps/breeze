package helper

import (
	"errors"
	"fmt"
	"regexp"
)

// sessionFolderACL limits a sessions\<key> folder to SYSTEM, Administrators
// and the one user signed in to that session. Manager.sessionACL is nil on
// platforms where handing the folder to its user by ownership does this.
type sessionFolderACL interface {
	// userSID returns the SID of the user signed in to the session, the same
	// identity Assist is launched as.
	userSID(sessionKey string) (string, error)
	// prepare runs before the config is written. Unless the folder already
	// grants exactly sid and holds a config, it puts a new one in its place,
	// closed to everyone but SYSTEM and Administrators and holding nothing but
	// the config, so nothing of an earlier user remains. An empty sid always
	// does that.
	prepare(dir, sid string) error
	// grant lets sid read the config and opens the folder to it. It runs only
	// once the config is in place.
	grant(dir, sid string) error
}

// userAccountSID matches the SID of a local, domain or Entra ID account.
// Well-known groups and service identities have other forms.
var userAccountSID = regexp.MustCompile(`\AS-1-(?:5-21|12-1)-\d+-\d+-\d+-\d+\z`)

func isUserAccountSID(sid string) bool { return userAccountSID.MatchString(sid) }

// identifySessionUserLocked refreshes the session's user. Must be called with
// m.mu held.
func (m *Manager) identifySessionUserLocked(state *sessionState) {
	if m.sessionACL == nil {
		return
	}
	sid, err := m.sessionACL.userSID(state.key)
	if err == nil && !isUserAccountSID(sid) {
		sid, err = "", fmt.Errorf("session user %q is not a user account", sid)
	}
	if err != nil {
		sid = ""
	}
	state.userSID, state.userSIDErr = sid, err
}

// grantDue reports whether the session's identified user still lacks access:
// the key changed hands, or an earlier grant was not possible.
func (s *sessionState) grantDue() bool {
	return s.userSID != "" && s.grantedSID != s.userSID
}

// prepareSessionFolder readies dir for a config write and returns the SID to
// grant access to afterwards, or "" for nobody. A failure leaves Assist on its
// defaults, so it is logged rather than returned: the config is still written
// and Assist still starts.
func (m *Manager) prepareSessionFolder(state *sessionState, dir string) string {
	if m.sessionACL == nil {
		return ""
	}
	state.grantedSID = ""
	if state.userSID == "" {
		state.warnNoGrant("the session user could not be identified", state.userSIDErr)
	}
	sid := state.userSID
	if state.openTo != sid {
		state.openTo = "" // from here on the folder may be closed to that user
	}
	if err := runInFolder(dir, func() error { return m.sessionACL.prepare(dir, sid) }); err != nil {
		if errors.Is(err, errFolderBusy) && state.openTo != "" {
			state.logOnce("the Breeze Assist session folder is busy; the previous settings stay in use", err)
			return ""
		}
		state.openTo = ""
		state.warnNoGrant("the session folder could not be secured", err)
		return ""
	}
	return sid
}

// grantSessionFolder opens dir to sid after the config write.
func (m *Manager) grantSessionFolder(state *sessionState, dir, sid string) {
	if m.sessionACL == nil || sid == "" {
		return
	}
	if err := runInFolder(dir, func() error { return m.sessionACL.grant(dir, sid) }); err != nil {
		state.warnNoGrant("the session folder could not be opened to its user", err)
		return
	}
	state.grantedSID, state.openTo = sid, sid
	state.logged = nil
}

func (s *sessionState) warnNoGrant(reason string, err error) {
	s.logOnce("Breeze Assist cannot read its settings and will use defaults: "+reason, err)
}

// logOnce logs one WARN per message until the next successful grant, so a
// later, different failure is not hidden behind the first.
func (s *sessionState) logOnce(msg string, err error) {
	if s.logged[msg] {
		return
	}
	if s.logged == nil {
		s.logged = make(map[string]bool)
	}
	s.logged[msg] = true
	detail := ""
	if err != nil {
		detail = err.Error()
	}
	log.Warn(msg, "session", s.key, "error", detail)
}
