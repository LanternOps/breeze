//go:build !windows

package sessionbroker

// SessionLockState is Windows-only; elsewhere nothing is known.
func SessionLockState(string) SessionLockReading { return SessionLockReading{} }
