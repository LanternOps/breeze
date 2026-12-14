//go:build !windows

package rollback

import (
	"context"
	"os"
	"testing"

	"github.com/breeze-rmm/agent/internal/agentfile"
)

// TestReconcileRefusesFilesOwnedByAnotherAccount: the state file and the
// note of the begun directive must belong to the account the agent runs as.
// One that another account owns is refused and set aside, even when its
// content is the agent's own and the start-up repair left it in place.
func TestReconcileRefusesFilesOwnedByAnotherAccount(t *testing.T) {
	for name, path := range map[string]func(statePath string) string{
		"state file": func(statePath string) string { return statePath },
		"begun note": begunRecordPath,
	} {
		t.Run(name, func(t *testing.T) {
			backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
			engine, d, statePath := reconcileEngine(t, backend, reconcileAt, "2.0.0")
			writeActiveRecord(t, engine, record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged})
			restore := agentfile.SimulateForeignOwnerForTesting(path(statePath))
			defer restore()

			requireRefused(t, engine.Reconcile(context.Background()), backend, engine, statePath)
			if _, err := os.Lstat(begunRecordPath(statePath)); !os.IsNotExist(err) {
				t.Errorf("note left in place after its record was refused (err=%v)", err)
			}
		})
	}
}
