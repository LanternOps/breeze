package backup

import (
	"context"
	"fmt"
	"net/http"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

func newParallelWriter(t *testing.T, transport http.RoundTripper) *storagesession.WriteProvider {
	t.Helper()
	return newParallelWriterID(t, transport, "snapshot-00000000-0000-4000-8000-000000000002")
}

func newParallelWriterID(t *testing.T, transport http.RoundTripper, id string, capabilities ...string) *storagesession.WriteProvider {
	t.Helper()
	expiry := time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)
	d := &storagesession.Descriptor{
		Version:           storagesession.ProtocolVersion,
		SessionID:         "0b6f0c7e-3d2a-4f5b-9e1c-8a7d6c5b4a39",
		Token:             strings.Repeat("s", 43),
		BaseURL:           seedScaleOrigin,
		ExpiresAt:         expiry,
		Deadline:          expiry,
		Capabilities:      append([]string{"resolve_batch", "renew", "put", "multipart", "list", "delete", "resume", "head", "digest_put"}, capabilities...),
		MaxBatch:          100,
		Scope:             storagesession.ScopeSnapshotWrite,
		SnapshotID:        id,
		PartSizeBytes:     64 << 20,
		ConditionalWrites: true,
	}
	creds := storagesession.Credentials{AgentID: "agent-7c1d", AgentToken: "test", ControlPlaneOrigins: []string{seedScaleOrigin}}
	client := &http.Client{Transport: transport}
	writer, err := storagesession.NewWriteProvider(t.Context(), d, creds, storagesession.Options{
		ControlClient: client, StorageClient: client, ControlCallsPerMinute: -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(writer.Close)
	return writer
}

// Let the first file of each 100-key group start its PUT before siblings
// claim their own URLs. This fixes the order at resolve boundaries (where
// racing cache misses can legitimately cost extra calls), not PUT concurrency.
type resolveGroup struct {
	first string
	ready chan struct{}
	once  sync.Once
}
type resolveGroupKey struct{}

type parallelTransport struct {
	calls, active, peak, puts atomic.Int32
	full                      chan struct{}
}

func (p *parallelTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodPut {
		group := r.Context().Value(resolveGroupKey{}).(*resolveGroup)
		group.once.Do(func() { close(group.ready) })
		n := p.active.Add(1)
		defer p.active.Add(-1)
		for prior := p.peak.Load(); n > prior; prior = p.peak.Load() {
			if p.peak.CompareAndSwap(prior, n) {
				break
			}
		}
		switch count := p.puts.Add(1); {
		case count == 8:
			close(p.full)
		case count < 8:
			select {
			case <-p.full:
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
		}
	}
	res, err := (seedScaleTransport{}).RoundTrip(r)
	if err != nil || path.Base(r.URL.Path) != "objects:resolve" {
		return res, err
	}
	p.calls.Add(1)

	return res, nil
}

// Route only file PUTs through the session so metadata calls cannot
// obscure the comparison.
type parallelSession struct {
	*checkpointSession
	writer *storagesession.WriteProvider
	groups map[string]*resolveGroup
	plans  []int
}

func (p *parallelSession) SeedPlanLimit() int { return p.writer.SeedPlanLimit() }
func (p *parallelSession) PrepareUploads(plan []providers.PlannedUpload) {
	if len(plan) > 0 {
		p.plans = append(p.plans, len(plan))
	}
	p.writer.PrepareUploads(plan)
	p.groups = make(map[string]*resolveGroup, len(plan))
	var g *resolveGroup
	for i, item := range plan {
		if i%100 == 0 {
			g = &resolveGroup{first: item.Key, ready: make(chan struct{})}
		}
		p.groups[item.Key] = g
	}
}

func (p *parallelSession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if !strings.Contains(key, "/files/") {
		return p.checkpointSession.UploadWithDigest(ctx, local, key)
	}
	g := p.groups[key]
	if g == nil {
		return providers.UploadDigest{}, fmt.Errorf("unplanned upload %s", key)
	}
	if g.first != key {
		select {
		case <-g.ready:
		case <-ctx.Done():
			return providers.UploadDigest{}, ctx.Err()
		}
	}
	return p.writer.UploadWithDigest(context.WithValue(ctx, resolveGroupKey{}, g), local, key)
}

func TestSeedParallelResolveCalls(t *testing.T) {
	const count = 2000
	m, base, root := checkpointManager(t)
	for i := 1; i < count; i++ {
		createTempFile(t, root, fmt.Sprintf("tiny-%04d", i), "abc")
	}
	for _, seed := range []bool{false, true} {
		tr := &parallelTransport{full: make(chan struct{})}
		writer := newParallelWriter(t, tr)
		if err := writer.EnableDigests("B", ""); err != nil {
			t.Fatal(err)
		}
		base.fakeIssuer = newFakeIssuer(writer.SnapshotID())
		session := &parallelSession{checkpointSession: base, writer: writer}
		manager := seedFixtureManager(session, root, privateStreamStage(t, t.TempDir()), "job")
		if seed {
			manager.config.Seed = m.config.Seed
		}
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		job, err := manager.RunBackupContext(ctx, nil)
		cancel()
		t.Logf("seed=%v puts=%d resolves=%d peak=%d plans=%v", seed, tr.puts.Load(), tr.calls.Load(), tr.peak.Load(), session.plans)
		// The seed spends one partial batch measuring the first worker window
		// before it can forecast a full 100-key grant.
		want := int32(20)
		if seed {
			want++
		}
		if err != nil || job.FilesBackedUp != count || tr.puts.Load() != count || tr.calls.Load() != want || tr.peak.Load() != 8 {
			t.Fatalf("seed=%v job=%+v err=%v", seed, job, err)
		}
		if !seed && (len(session.plans) != 1 || session.plans[0] != count) {
			t.Fatalf("ordinary plans=%v", session.plans)
		}
	}
}
