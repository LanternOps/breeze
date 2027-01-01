//go:build !linux

package main

import "github.com/breeze-rmm/agent/internal/watchdog"

// restorableAgentBinary is nil outside Linux. On macOS the .pkg installs the
// agent, and which folder a missing one belongs in is not known. On Windows a
// helper script swaps it, and a missing one may have been quarantined.
func restorableAgentBinary() *watchdog.AgentBinary { return nil }
