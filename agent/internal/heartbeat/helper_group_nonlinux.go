//go:build !linux

package heartbeat

// startLinuxIPCGroupReconciler is a no-op off Linux: macOS reconciles the
// breeze group before it starts a desktop helper (helper_group_darwin.go), and
// Windows helpers use a named pipe with its own SDDL.
func (h *Heartbeat) startLinuxIPCGroupReconciler() {}
