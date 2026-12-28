//go:build !windows

package heartbeat

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/flashguard"
	rollbackstate "github.com/breeze-rmm/agent/internal/rollback"
	"github.com/breeze-rmm/agent/internal/updater"
)

// honestRollback is one swap through the real backend: the agent's own
// component paths, a directive signed with a test key, and the journal Swap
// writes.
type honestRollback struct {
	backend    *agentRollbackBackend
	directive  rollbackstate.Directive
	key        ed25519.PublicKey
	dataDir    string
	install    string
	live       map[string]string
	components []string
}

func newHonestRollback(t *testing.T) *honestRollback {
	t.Helper()
	restore := flashguard.SetDefault(flashguard.New(t.TempDir()))
	t.Cleanup(restore)

	root := t.TempDir()
	h := &honestRollback{dataDir: filepath.Join(root, "data"), install: filepath.Join(root, "install"), live: map[string]string{}, components: []string{"agent", "backup"}}
	staging := filepath.Join(root, "staging")
	for _, dir := range []string{h.dataDir, h.install, staging} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	platform := runtime.GOOS
	if platform == "darwin" {
		platform = "macos"
	}
	signedAt := time.Date(2026, 8, 25, 12, 0, 0, 0, time.UTC)
	d := rollbackstate.Directive{
		SchemaVersion: 1, RollbackID: "rollback-honest", DeviceID: "device-1", OrgID: "org-1",
		Platform: platform, Architecture: runtime.GOARCH, CurrentVersion: "2.0.0", TargetVersion: "1.9.0",
		ComponentVersions: map[string]rollbackstate.ComponentVersion{}, ReleaseManifest: "{}", ManifestSignature: "manifest", ManifestSigningKeyID: "manifest-key",
		Reason: "regression", AuthorizedBy: "user-1",
		ApprovedAt: signedAt.Add(-time.Minute).Format("2006-01-02T15:04:05Z"), ExpiresAt: signedAt.Add(time.Minute).Format("2006-01-02T15:04:05Z"),
		DirectiveSigningKeyID: "key-1",
	}
	staged := updater.StagedRollbackSet{DirectiveID: d.RollbackID}
	componentPaths := map[rollbackstate.Component]string{}
	for _, component := range h.components {
		live := filepath.Join(h.install, "breeze-"+component)
		writeHonestFile(t, live, "old "+component)
		h.live[component] = live
		componentPaths[rollbackstate.Component(component)] = live
		stagedPath := filepath.Join(staging, component)
		writeHonestFile(t, stagedPath, "target "+component)
		d.ComponentVersions[component] = rollbackstate.ComponentVersion{Current: "2.0.0", Target: "1.9.0"}
		d.Artifacts = append(d.Artifacts, rollbackstate.Artifact{Component: rollbackstate.Component(component), CurrentVersion: "2.0.0", TargetVersion: "1.9.0", DownloadURL: "https://updates.example/" + component, SHA256: strings.Repeat("a", 64), Size: 10})
		staged.Artifacts = append(staged.Artifacts, updater.StagedRollbackArtifact{RollbackArtifactMetadata: updater.RollbackArtifactMetadata{Component: updater.RollbackComponent(component)}, StagedPath: stagedPath})
	}
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := rollbackstate.CanonicalBytes(d)
	if err != nil {
		t.Fatal(err)
	}
	d.DirectiveSignature = base64.StdEncoding.EncodeToString(ed25519.Sign(private, payload))
	h.directive, h.key = d, public
	h.backend = &agentRollbackBackend{
		componentPaths: componentPaths,
		journalPath:    filepath.Join(h.dataDir, "agent-rollback-swap.json"),
		staged:         staged,
		currentVersions: func() map[rollbackstate.Component]string {
			return map[rollbackstate.Component]string{"agent": "2.0.0", "backup": "2.0.0"}
		},
	}
	// Swap holds the process-wide mutation lease until recovery or commit; a
	// failed test must not leave it held for the next one.
	t.Cleanup(func() {
		h.backend.mu.Lock()
		defer h.backend.mu.Unlock()
		h.backend.releaseMutationLease()
	})
	return h
}

func writeHonestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}

// swap runs the backend's own Swap and returns the journal it wrote.
func (h *honestRollback) swap(t *testing.T) map[string]any {
	t.Helper()
	if err := h.backend.Swap(context.Background(), h.directive); err != nil {
		t.Fatalf("swap: %v", err)
	}
	for _, component := range h.components {
		if got := readHonestFile(t, h.live[component]); got != "target "+component {
			t.Fatalf("%s = %q after swap, want the target", component, got)
		}
	}
	payload, err := os.ReadFile(h.backend.journalPath)
	if err != nil {
		t.Fatalf("journal after swap: %v", err)
	}
	var journal map[string]any
	if err := json.Unmarshal(payload, &journal); err != nil {
		t.Fatal(err)
	}
	return journal
}

func (h *honestRollback) rewriteJournal(t *testing.T, journal map[string]any) {
	t.Helper()
	payload, err := json.Marshal(journal)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.backend.journalPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
}

func readHonestFile(t *testing.T, path string) string {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(got)
}

func (h *honestRollback) requireSet(t *testing.T, which string) {
	t.Helper()
	for _, component := range h.components {
		if got := readHonestFile(t, h.live[component]); got != which+" "+component {
			t.Errorf("%s = %q, want the %s set", component, got, which)
		}
	}
	entries, _ := os.ReadDir(h.install)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".breeze-rollback-") || strings.Contains(e.Name(), ".breeze-recover-") {
			t.Errorf("recovery material %s left behind", e.Name())
		}
	}
	if _, err := os.Lstat(h.backend.journalPath); !os.IsNotExist(err) {
		t.Errorf("journal left after the rollback ended (err=%v)", err)
	}
}

// TestRollbackBackendRecoversEveryInterruptedStage: a swap made by the
// backend and interrupted at any stage recovers the old set through the same
// backend, with the journal it wrote itself.
func TestRollbackBackendRecoversEveryInterruptedStage(t *testing.T) {
	for _, stage := range []string{"prepared", "swapping", "swapped"} {
		t.Run(stage, func(t *testing.T) {
			h := newHonestRollback(t)
			journal := h.swap(t)
			artifacts := journal["artifacts"].([]any)
			switch stage {
			case "prepared":
				// Nothing renamed yet: every live file is still old and every
				// staged copy is still beside it.
				for index, component := range h.components {
					entry := artifacts[index].(map[string]any)
					writeHonestFile(t, h.live[component], "old "+component)
					writeHonestFile(t, entry["newPath"].(string), "target "+component)
				}
				journal["next"] = 0
			case "swapping":
				// Stopped after the first rename.
				entry := artifacts[1].(map[string]any)
				writeHonestFile(t, h.live["backup"], "old backup")
				writeHonestFile(t, entry["newPath"].(string), "target backup")
				journal["next"] = 1
			}
			journal["state"] = stage
			h.rewriteJournal(t, journal)

			if err := h.backend.Recover(context.Background(), h.directive); err != nil {
				t.Fatalf("recover the agent's own %s journal: %v", stage, err)
			}
			h.requireSet(t, "old")
		})
	}
}

// restartCountingBackend is the real backend with the service restart
// counted instead of run.
type restartCountingBackend struct {
	*agentRollbackBackend
	restarts int
}

func (b *restartCountingBackend) Restart(context.Context, rollbackstate.Directive) error {
	b.restarts++
	return nil
}

// reconcileHonest writes the state the agent writes before its restart (the
// record and the note that it began the directive) and reconciles it through
// the real backend.
func (h *honestRollback) reconcileHonest(t *testing.T, running map[rollbackstate.Component]string) (*rollbackstate.Engine, *restartCountingBackend) {
	t.Helper()
	digest, err := rollbackstate.DirectiveDigest(h.directive)
	if err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(h.dataDir, "agent-rollback-state.json")
	state, err := json.Marshal(map[string]any{"schemaVersion": 1, "active": map[string]any{"digest": digest, "directive": h.directive, "phase": "restart_requested"}, "tombstones": map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(statePath, state, 0o600); err != nil {
		t.Fatal(err)
	}
	begun := []byte(`{"schemaVersion":1,"rollbackId":"` + h.directive.RollbackID + `","digest":"` + digest + `"}`)
	if err := os.WriteFile(filepath.Join(h.dataDir, "agent-rollback-begun.json"), begun, 0o600); err != nil {
		t.Fatal(err)
	}
	h.backend.currentVersions = func() map[rollbackstate.Component]string { return running }
	backend := &restartCountingBackend{agentRollbackBackend: h.backend}
	engine := rollbackstate.NewEngine(rollbackstate.NewStore(statePath), rollbackstate.Environment{
		DeviceID: h.directive.DeviceID, OrgID: h.directive.OrgID, Platform: h.directive.Platform, Architecture: h.directive.Architecture,
		CurrentVersion: "1.9.0", Now: func() time.Time { return time.Date(2026, 8, 25, 12, 5, 0, 0, time.UTC) }, Backend: backend,
		VerifySignature: func(keyID string, payload, signature []byte) error {
			if keyID != "key-1" || !ed25519.Verify(h.key, payload, signature) {
				return errors.New("untrusted")
			}
			return nil
		},
	})
	if err := engine.Reconcile(context.Background()); err != nil {
		t.Fatalf("reconcile the agent's own rollback: %v", err)
	}
	return engine, backend
}

// TestRollbackBackendRecoversUnhealthyTargetAfterRestart: after the swap
// and restart the target does not report its version, so reconciliation
// restores the old set through the real backend and asks for one restart.
func TestRollbackBackendRecoversUnhealthyTargetAfterRestart(t *testing.T) {
	h := newHonestRollback(t)
	h.swap(t)
	engine, backend := h.reconcileHonest(t, map[rollbackstate.Component]string{"agent": "2.0.0", "backup": "2.0.0"})
	h.requireSet(t, "old")
	if backend.restarts != 1 {
		t.Errorf("restarts = %d after recovering an unhealthy target, want 1", backend.restarts)
	}
	if engine.Active() {
		t.Error("rollback still active after recovery")
	}
}

// TestRollbackBackendCommitsHealthyTargetAfterRestart: a target that reports
// its version after the restart is made permanent through the real backend.
func TestRollbackBackendCommitsHealthyTargetAfterRestart(t *testing.T) {
	h := newHonestRollback(t)
	h.swap(t)
	engine, backend := h.reconcileHonest(t, map[rollbackstate.Component]string{"agent": "1.9.0", "backup": "1.9.0"})
	h.requireSet(t, "target")
	if backend.restarts != 0 {
		t.Errorf("restarts = %d after a healthy target, want 0", backend.restarts)
	}
	if engine.Active() {
		t.Error("rollback still active after commit")
	}
}
