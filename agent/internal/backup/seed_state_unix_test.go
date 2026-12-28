//go:build !windows

package backup

import (
	"errors"
	"os"
	"testing"
)

func TestSeedStateSharedStaging(t *testing.T) {
	stage := privateStreamStage(t, t.TempDir())
	if err := os.Chmod(stage, 0777); err != nil {
		t.Fatal(err)
	}
	m := seedStateManager(t, stage, func() {})
	if _, err := m.RunBackupContext(t.Context(), nil); !errors.Is(err, ErrUntrustedStateDir) {
		t.Errorf("seed refusal: %v", err)
	}
	ordinary := seedStateManager(t, stage, func() { t.Fatal("ordinary probe") })
	ordinary.config.Seed = nil
	if job, err := ordinary.RunBackupContext(t.Context(), nil); err != nil || job.Snapshot == nil {
		t.Fatal(job, err)
	}
}

func shareSeedParent(t *testing.T, path string) func() {
	if err := os.Chmod(path, 0755); err != nil {
		t.Fatal(err)
	}
	return func() {
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0755 {
			t.Fatal(info, err)
		}
	}
}
