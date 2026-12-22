//go:build !windows

package heartbeat

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	rollbackstate "github.com/breeze-rmm/agent/internal/rollback"
)

func verifiedBackendDirective() rollbackstate.Directive {
	return rollbackstate.Directive{
		SchemaVersion: 1, RollbackID: "rollback-backend", DeviceID: "device-1", OrgID: "org-1",
		Platform: "linux", Architecture: "amd64", CurrentVersion: "2.0.0", TargetVersion: "1.9.0",
		ComponentVersions: map[string]rollbackstate.ComponentVersion{"agent": {Current: "2.0.0", Target: "1.9.0"}},
		Artifacts:         []rollbackstate.Artifact{{Component: "agent", CurrentVersion: "2.0.0", TargetVersion: "1.9.0", DownloadURL: "https://updates.example/agent", SHA256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", Size: 10}},
		ApprovedAt:        "2026-08-25T11:59:00Z", ExpiresAt: "2026-08-25T12:01:00Z",
		DirectiveSigningKeyID: "key-1",
	}
}

// TestRollbackBackendRefusesJournalNamingForeignPaths: recovery and commit
// through the backend act only on the agent's own component paths. A journal
// written to the data directory that names any other file is refused.
func TestRollbackBackendRefusesJournalNamingForeignPaths(t *testing.T) {
	for _, op := range []string{"recover", "finalize"} {
		t.Run(op, func(t *testing.T) {
			root := t.TempDir()
			install := filepath.Join(root, "install")
			outside := filepath.Join(root, "outside")
			for _, dir := range []string{install, outside} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			agentPath := filepath.Join(install, "breeze-agent")
			unrelated := filepath.Join(outside, "unrelated")
			payload := filepath.Join(outside, "other bytes")
			for path, content := range map[string]string{agentPath: "agent", unrelated: "unrelated", payload: "other bytes"} {
				if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			journalPath := filepath.Join(root, "agent-rollback-swap.json")
			state := "swapped"
			// The journal carries the verified directive's own digest, so it is
			// refused for its paths, not for the digest.
			digest, err := rollbackstate.DirectiveDigest(verifiedBackendDirective())
			if err != nil {
				t.Fatal(err)
			}
			journal, _ := json.Marshal(map[string]any{
				"schemaVersion": 1, "directiveId": "rollback-backend", "directiveDigest": digest, "state": state, "next": 0,
				"artifacts": []map[string]string{{"component": "agent", "livePath": unrelated, "backupPath": payload, "newPath": payload + ".new"}},
			})
			if err := os.WriteFile(journalPath, journal, 0o600); err != nil {
				t.Fatal(err)
			}
			backend := &agentRollbackBackend{
				componentPaths: map[rollbackstate.Component]string{"agent": agentPath},
				journalPath:    journalPath,
			}
			if op == "recover" {
				err = backend.Recover(context.Background(), verifiedBackendDirective())
			} else {
				err = backend.Finalize(context.Background(), verifiedBackendDirective())
			}
			if err == nil {
				t.Errorf("%s accepted a journal naming paths outside the agent's components", op)
			}
			for path, want := range map[string]string{unrelated: "unrelated", payload: "other bytes", agentPath: "agent"} {
				got, rerr := os.ReadFile(path)
				if rerr != nil || string(got) != want {
					t.Errorf("%s = %q (err=%v) after a refused %s, want %q", path, got, rerr, op, want)
				}
			}
			if _, err := os.Lstat(journalPath); !os.IsNotExist(err) {
				t.Errorf("refused journal still in place (err=%v)", err)
			}
		})
	}
}
