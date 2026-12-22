package sessionbroker

// SessionLockReading is one read of a Windows session's lock and connection
// state (SessionLockState). A field is meaningful only when its Known flag is
// set.
type SessionLockReading struct {
	Locked    bool // the session's desktop is locked
	LockKnown bool

	// Disconnected: the session has no client attached (a remote desktop
	// closed without signing out). Nothing shows it, and reconnecting asks
	// for the user's password.
	Disconnected bool
	ConnectKnown bool
}
