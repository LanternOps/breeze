package main

import (
	"slices"
	"testing"
)

// A wrong path here turns the restore off without failing anything else.
func TestRestorableAgentBinaryPaths(t *testing.T) {
	bin := restorableAgentBinary()
	if bin.Path != "/usr/local/bin/breeze-agent" || bin.ServiceFile != "/etc/systemd/system/breeze-agent.service" {
		t.Errorf("binary %s, service file %s", bin.Path, bin.ServiceFile)
	}
	want := []string{"/var/lib/breeze/breeze-agent.backup", "/usr/local/bin/breeze-agent.bak"}
	if !slices.Equal(bin.Backups, want) {
		t.Errorf("backups = %v, want %v", bin.Backups, want)
	}
}
