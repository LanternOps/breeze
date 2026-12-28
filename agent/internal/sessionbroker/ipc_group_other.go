//go:build !darwin && !linux

package sessionbroker

import "errors"

// errIPCGroupUnsupported is returned by the EnsureIPCGroupMember stub. On
// Linux the agent manages breeze-group membership through
// ReconcileLinuxIPCGroupMembers instead.
var errIPCGroupUnsupported = errors.New("sessionbroker: breeze group membership management is not supported on this platform")

// EnsureIPCGroup is a no-op on Windows, which uses a named pipe with its own
// SDDL, not a filesystem group.
func EnsureIPCGroup() error { return nil }

// EnsureIPCGroupMember is unsupported off macOS.
//
// It returns errIPCGroupUnsupported rather than silently reporting success so a
// caller that reaches it on the wrong platform learns about it. The only caller
// is macOS-gated.
func EnsureIPCGroupMember(username string) (bool, error) {
	return false, errIPCGroupUnsupported
}
