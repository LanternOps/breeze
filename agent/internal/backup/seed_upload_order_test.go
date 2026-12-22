package backup

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestSeedSkipsCoveredUpload(t *testing.T) {
	m, p, root := checkpointManager(t)
	covered := createTempFile(t, root, "covered", "abc")
	base := brokeredJournalID
	att := seedAttestedBase(t, p.backing, m, base, covered)
	m.config.BaseSnapshotID = &base
	m.config.BaseAttestation = att
	b := m.config.Seed.Block
	b.BaseSnapshotID = &base
	b.BaseManifestSHA256 = &att.ManifestSHA256
	b.Ordinal = 2
	if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	if !p.published.Load() || uploadedSource(p.fakeIssuer, "covered") || !uploadedSource(p.fakeIssuer, "new") {
		t.Fatalf("want only the new file uploaded: %v", p.uploadedKeys())
	}
}

type drainSession struct {
	*checkpointSession
	finished, atPublish     atomic.Int32
	planned, retired, early bool
}

func (p *drainSession) PrepareUploads(plan []providers.PlannedUpload) {
	if len(plan) > 0 {
		p.planned = true
		p.retired = false
		return
	}
	p.retired = p.planned && p.finished.Load() == 2
}

func (p *drainSession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") {
		defer p.finished.Add(1)
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func (p *drainSession) BeginSeedPublish() {
	if !p.retired {
		p.early = true
	}
	p.atPublish.CompareAndSwap(-1, p.finished.Load())
	p.checkpointSession.BeginSeedPublish()
}

func TestSeedPublishAfterUploads(t *testing.T) {
	defer setUploadConcurrencyForTest(2)()
	m, p, root := checkpointManager(t)
	createTempFile(t, root, "second", "xyz")
	session := &drainSession{checkpointSession: p}
	session.atPublish.Store(-1)
	m.config.Provider = session
	if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	if session.early {
		t.Fatal("publish began before drained upload plan was retired")
	}
	if got := session.atPublish.Load(); got != 2 {
		t.Fatalf("released publish reserve after %d of 2 uploads", got)
	}
}
