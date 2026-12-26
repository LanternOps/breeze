package sessionbroker

// consoleLockTracker turns successive console lock readings into lock and
// unlock events. Seed it with the reading the caller already acted on, so a
// flip between that reading and the watcher's first tick is still reported.
type consoleLockTracker bool

// observe records locked and returns the event for a flip from the last
// reading, or false when the state is unchanged.
func (t *consoleLockTracker) observe(locked bool) (SessionEventType, bool) {
	if bool(*t) == locked {
		return "", false
	}
	*t = consoleLockTracker(locked)
	if locked {
		return SessionLock, true
	}
	return SessionUnlock, true
}
