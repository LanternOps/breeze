//go:build !windows

package updater

import (
	"os"
	"path/filepath"
	"testing"
)

// #14425: the watchdog updates itself through this updater too. The agent is not
// replaced then, so it must not be restarted, nor find the marker that says it was:
// it would take its unchanged version for a failed update and hold off its own.
func TestUpdateTo_OnlyAnAgentUpdateRestartsTheAgent(t *testing.T) {
	for _, component := range []string{"agent", "watchdog"} {
		t.Run(component, func(t *testing.T) {
			dir := t.TempDir()
			markerPath := filepath.Join(dir, UpdateMarkerName)
			origPath, origRestart := updateMarkerPath, restartAgent
			t.Cleanup(func() { updateMarkerPath, restartAgent = origPath, origRestart })
			updateMarkerPath = func() string { return markerPath }
			restarts := 0
			restartAgent = func() error { restarts++; return nil }
			// The stand-in binary has no signature, and macOS would refuse it.
			stubStagedSignatureCheck(t, func(string) error { return nil })

			content := []byte("new binary")
			srv := downloadServer(t, func(host string) downloadInfo {
				return signedDownloadInfo(t, "1.2.3", component, "http://"+host+"/binary", content)
			}, content, 0, 0)
			defer srv.Close()
			target := filepath.Join(dir, "breeze-"+component)
			if err := os.WriteFile(target, []byte("old binary"), 0o755); err != nil {
				t.Fatal(err)
			}

			u := newTestUpdater(t, srv, Config{Component: component, BinaryPath: target, BackupPath: target + ".bak"})
			if err := u.UpdateTo("1.2.3"); err != nil {
				t.Fatal(err)
			}

			if got, err := os.ReadFile(target); err != nil || string(got) != "new binary" {
				t.Fatalf("the binary is %q (%v)", got, err)
			}
			marker, err := os.ReadFile(markerPath)
			if component == "agent" {
				if restarts != 1 || string(marker) != "1.2.3" {
					t.Errorf("%d restarts, marker %q (%v)", restarts, marker, err)
				}
			} else if restarts != 0 || !os.IsNotExist(err) {
				t.Errorf("%d restarts of the agent, marker %q (%v), want neither", restarts, marker, err)
			}
		})
	}
}
