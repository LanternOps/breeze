//go:build !darwin || !cgo

package userhelper

import "github.com/breeze-rmm/agent/internal/ipc"

// ProbeTCCPermissions is a no-op on non-macOS platforms or when CGO is disabled.
func ProbeTCCPermissions(_ string, _ bool, _ bool) *ipc.TCCStatus {
	return nil
}

// RequestScreenRecording is a no-op on non-macOS platforms or when CGO is disabled.
func RequestScreenRecording() bool {
	return false
}

// RequestAccessibility is a no-op on non-macOS platforms or when CGO is disabled.
func RequestAccessibility() bool {
	return false
}

// showTCCDialog is a no-op on non-macOS platforms or when CGO is disabled.
func showTCCDialog(_ []string) {}

// RunTCCCheckLoop is a no-op on non-macOS platforms or when CGO is disabled.
func RunTCCCheckLoop(conn *ipc.Conn, stopChan chan struct{}, desktopContext, binaryKind string, agentHandlesNotice bool, guard selfRestartGuard) {
}
