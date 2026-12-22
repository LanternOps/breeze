package backup

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func TestSeedLaterRunBase(t *testing.T) {
	t.Run("missing-part/series=false", func(t *testing.T) {
		m, p, _ := checkpointManager(t)
		v := committedVector(t, "one")
		id := v.snapshotID()
		p.backing.files = v.store()
		delete(p.backing.files, v.Parts[0].Key)
		att := attestationOfStored(t, p.backing, id)
		m.config.BaseSnapshotID = &id
		m.config.BaseAttestation = att
		b := m.config.Seed.Block
		b.SeriesID = nil
		b.BaseSnapshotID = &id
		b.BaseManifestSHA256 = &att.ManifestSHA256
		_, err := m.RunBackupContext(t.Context(), nil)
		if err == nil || !strings.Contains(err.Error(), "base_unavailable") || p.puts.Load() != 0 || manifestPublished(p.fakeIssuer, brokeredIssuedID) {
			t.Fatal("expected base_unavailable before uploads", err)
		}
	})

	for _, series := range []bool{false, true} {
		for _, problem := range []string{"missing", "layout", "checkpoint-layout", "digest", "id", "valid"} {
			t.Run(fmt.Sprintf("%s/series=%t", problem, series), func(t *testing.T) {
				m, p, root := checkpointManager(t)
				b := m.config.Seed.Block
				if !series {
					b.SeriesID = nil
				}
				id := brokeredJournalID
				att := seedAttestedBase(t, p.backing, m, id, filepath.Join(root, "new"))
				switch problem {
				case "missing":
					delete(p.backing.files, att.ManifestKey)
				case "layout", "checkpoint-layout":
					s := &Snapshot{ID: id, BackupIdentity: "different", Files: []SnapshotFile{}}
					if problem == "checkpoint-layout" {
						s.CoverageKind = checkpointKind
						s.Coverage = &SeedCoverage{}
					}
					storeManifest(t, p.backing, s)
					att = attestationOfStored(t, p.backing, id)
				}
				m.config.BaseSnapshotID = &id
				m.config.BaseAttestation = att
				b.BaseSnapshotID = &id
				b.BaseManifestSHA256 = &att.ManifestSHA256
				if problem == "digest" {
					wrong := strings.Repeat("a", 64)
					b.BaseManifestSHA256 = &wrong
				}
				if problem == "id" {
					wrong := brokeredIssuedID
					b.BaseSnapshotID = &wrong
				}
				job, err := m.RunBackupContext(t.Context(), nil)
				switch {
				case problem == "valid":
					if err != nil || job.Snapshot == nil || job.Snapshot.CoverageKind != checkpointKind {
						t.Fatal("expected checkpoint", err)
					}
				case !series && (problem == "missing" || problem == "layout"):
					if err != nil || job.Snapshot == nil || job.Snapshot.CoverageKind != "" || p.seed || p.published.Load() || !uploadedSource(p.fakeIssuer, "new") {
						t.Fatal("expected ordinary full run", err)
					}
				default:
					if err == nil || !strings.Contains(err.Error(), "base_unavailable") || p.puts.Load() != 0 {
						t.Fatal("expected base_unavailable before uploads", err)
					}
				}
			})
		}
	}
}
