package sessionbroker

import "context"

// preferredLinuxRunAsUserSession binds runAs=user to the account that owns
// the active seat0 session, so a second signed-in user's helper never
// receives a script meant for the console user. The helper's UID is the
// kernel-verified peer UID.
func (b *Broker) preferredLinuxRunAsUserSession() *Session {
	uid, known := b.linuxConsoleUID()
	return b.preferredRunAsUserSessionOwnedBy(func(s *Session) bool { return s.UID == uid }, known)
}

// preferredDarwinRunAsUserSession binds runAs=user to the macOS console user
// tracked by SetConsoleUser, so with fast user switching a backgrounded
// user's helper never receives a script meant for the user at the screen.
// At the login window nobody is at the console and nothing is delivered.
func (b *Broker) preferredDarwinRunAsUserSession() *Session {
	_, console := b.snapshotSessions()
	return b.preferredRunAsUserSessionOwnedBy(func(s *Session) bool { return s.Username == console }, console != "")
}

func (b *Broker) linuxConsoleUID() (uint32, bool) {
	if b.linuxConsoleUIDFn != nil {
		return b.linuxConsoleUIDFn()
	}
	ctx, cancel := context.WithTimeout(context.Background(), linuxDesktopLogindTimeout)
	defer cancel()
	s, err := LinuxActiveSeatSession(ctx)
	if err != nil || s == nil || s.State == "closing" {
		return 0, false
	}
	return s.UID, true
}

// preferredRunAsUserSessionOwnedBy returns the newest run_as_user helper that
// isConsole accepts. When the console owner is unknown (no active seat, or
// the lookup failed) it delivers only if every helper belongs to one account,
// and refuses rather than choose between two users.
func (b *Broker) preferredRunAsUserSessionOwnedBy(isConsole func(*Session) bool, known bool) *Session {
	var best *Session
	owners := map[uint32]bool{}
	excluded := 0
	for _, s := range b.SessionsWithScope("run_as_user") {
		if known && !isConsole(s) {
			excluded++
			continue
		}
		owners[s.UID] = true
		if betterSession(s, best) {
			best = s
		}
	}
	if !known && len(owners) > 1 {
		log.Warn("run_as_user delivery refused: console user unknown and several users have helpers", "users", len(owners))
		return nil
	}
	if best == nil && excluded > 0 {
		log.Warn("run_as_user delivery suppressed: helper exists only for users other than the console user", "excluded", excluded)
	}
	return best
}
