//go:build !windows

package sessionbroker

// SessionLockState is Windows-only; elsewhere the state is never known.
func SessionLockState(string) (locked, known bool) { return false, false }
