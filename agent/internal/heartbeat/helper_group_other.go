//go:build !darwin

package heartbeat

// ensureDarwinHelperIPCGroupMembership is a no-op off macOS. Linux keeps the
// breeze group in line with logind's graphical sessions in its own loop
// (startLinuxIPCGroupReconciler); Windows helpers use a named pipe with its own
// SDDL rather than a filesystem group.
func ensureDarwinHelperIPCGroupMembership() map[string]bool { return nil }
