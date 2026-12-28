package backup

import (
	"strings"
	"testing"
	"time"
)

func TestSeedStoredCheckExpiry(t *testing.T) {
	// A seven-day-old journal expires independently, so a restart alone
	// cannot detect an increase in the stored check trust window.
	const week = 7 * 24 * time.Hour
	rec := journalVerification{StoredObjectCheck: storedCheckOK, VerifiedAt: time.Unix(1, 0)}
	for _, tc := range []struct {
		age   time.Duration
		fresh bool
	}{
		{week, true},
		{week + time.Nanosecond, false},
	} {
		if got := storedCheckFresh(rec, rec.VerifiedAt.Add(tc.age)); got != tc.fresh {
			t.Errorf("stored check fresh at %v = %t, want %t", tc.age, got, tc.fresh)
		}
	}
}

func TestSeedMissingBaseID(t *testing.T) {
	// Each signal alone makes a dispatch without a block base ID invalid.
	for _, tc := range []struct {
		name      string
		configure func(*BackupManager)
	}{
		{"later ordinal", func(m *BackupManager) { m.config.Seed.Block.Ordinal = 2 }},
		{"manifest digest", func(m *BackupManager) {
			hash := strings.Repeat("a", 64)
			m.config.Seed.Block.BaseManifestSHA256 = &hash
		}},
		{"outer base", func(m *BackupManager) {
			id := brokeredJournalID
			m.config.BaseSnapshotID = &id
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, p, _ := checkpointManager(t)
			tc.configure(m)
			_, err := m.RunBackupContext(t.Context(), nil)
			if err == nil || !strings.Contains(err.Error(), "base_unavailable: missing seed base id") {
				t.Errorf("expected missing seed base id, got %v", err)
			}
			if p.DigestsEnabled() || len(p.uploadedKeys()) != 0 {
				t.Fatal("invalid seed reached destination preparation or upload")
			}
		})
	}
}
