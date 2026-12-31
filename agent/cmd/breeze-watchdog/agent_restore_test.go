//go:build !windows

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/watchdog"
)

// stubMissingAgent is a device whose agent binary is gone. Its one backup is
// taken as usable, so these tests cover when a repair runs, not what it
// accepts (internal/watchdog tests that).
func stubMissingAgent(t *testing.T) (repairs *int) {
	t.Helper()
	dir := t.TempDir()
	service := filepath.Join(dir, "breeze-agent.service")
	if err := os.WriteFile(service, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	repairs = new(int)
	orig := restorableAgentBinaryFn
	t.Cleanup(func() { restorableAgentBinaryFn = orig })
	restorableAgentBinaryFn = func() *watchdog.AgentBinary {
		*repairs++
		return &watchdog.AgentBinary{Path: filepath.Join(dir, "breeze-agent"), ServiceFile: service}
	}
	return repairs
}

func newTestJournal(t *testing.T) *watchdog.Journal {
	t.Helper()
	journal, err := watchdog.NewJournal(t.TempDir(), 10, 3)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = journal.Close() })
	return journal
}

func wantJournaled(t *testing.T, journal *watchdog.Journal, event string) {
	t.Helper()
	entries, err := journal.ReadFromDisk()
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.Event == event {
			return
		}
	}
	t.Errorf("%s was not journaled in %+v", event, entries)
}

func TestWatchdogRecoveryRepairsTheAgentBinary(t *testing.T) {
	t.Setenv("PATH", t.TempDir()) // no systemctl or launchctl: never touch this machine's agent
	repairs := stubMissingAgent(t)
	journal := newTestJournal(t)
	recovery := newAgentRecovery(watchdog.Config{MaxRecoveryAttempts: 3, RecoveryCooldown: time.Minute}, journal)

	_, _ = recovery.Attempt(watchdog.RecoveryRequest{Intent: watchdog.RecoveryIntentEnsureStart})

	if *repairs != 1 {
		t.Errorf("repairs = %d, want 1", *repairs)
	}
	wantJournaled(t, journal, "recovery.agent_binary_restore_failed")
}

// An update backs up and checks the installed binary first. That fails if it
// is missing, and replaces the good backup if it is damaged.
func TestWatchdogUpdateRepairsTheAgentBinaryFirst(t *testing.T) {
	repairs := stubMissingAgent(t)
	// The updater asks for the server when it starts the download, which is
	// after it has looked at the installed binary and before it backs it up.
	repairsAtDownload := -1
	serverURL := func() string {
		repairsAtDownload = *repairs
		return "http://127.0.0.1:9"
	}
	installed := filepath.Join(t.TempDir(), "breeze-agent")
	if err := os.WriteFile(installed, []byte("agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	origConfig, origPath := updateTrustConfigFn, agentBinaryPathFn
	t.Cleanup(func() { updateTrustConfigFn, agentBinaryPathFn = origConfig, origPath })
	agentBinaryPathFn = func() string { return installed }
	updateTrustConfigFn = func() (*config.Config, error) { return &config.Config{}, nil }

	tokens := &tokenHolder{}
	tokens.Replace("token")

	err := doUpdateAgent("2.0.0", serverURL, tokens, newTestJournal(t))
	if err == nil {
		t.Fatal("the update succeeded without a download")
	}
	if *repairs != 1 || repairsAtDownload != 1 {
		t.Errorf("repairs = %d, %d at the download (-1: none was tried); want 1 before it (%v)", *repairs, repairsAtDownload, err)
	}
}

func TestRestoreAgentBackupInstallsAnExecutable(t *testing.T) {
	dir := t.TempDir()
	path, backup := filepath.Join(dir, "breeze-agent"), filepath.Join(dir, "backup")
	if err := os.WriteFile(backup, []byte("agent"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := restoreAgentBackup(path, backup); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, []byte("agent")) {
		t.Errorf("installed %q, %v", got, err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o755 {
		t.Errorf("installed binary = %v, %v, want mode 755", info, err)
	}
	if _, err := os.Stat(backup); err != nil {
		t.Errorf("the backup is gone: %v", err)
	}
}
