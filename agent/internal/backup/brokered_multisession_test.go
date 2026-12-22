package backup

import (
	"context"
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const brokeredSecondIssuedID = "snapshot-20261129T101500Z-333333333333333333333333"

// sessionDyingIssuer stores the first allowed content objects and then
// answers every further content upload the way a reaped storage session
// does. Control objects (lease, manifest) are not counted.
type sessionDyingIssuer struct {
	*fakeIssuer
	mu      sync.Mutex
	allowed int
	stored  int
}

func (p *sessionDyingIssuer) UploadWithDigest(ctx context.Context, localPath, remotePath string) (providers.UploadDigest, error) {
	if strings.Contains(remotePath, "/"+snapshotFilesDir+"/") {
		p.mu.Lock()
		if p.stored >= p.allowed {
			p.mu.Unlock()
			p.record("upload:" + remotePath)
			return providers.UploadDigest{}, errTestSessionGone
		}
		p.stored++
		p.mu.Unlock()
	}
	return p.fakeIssuer.UploadWithDigest(ctx, localPath, remotePath)
}

func (p *sessionDyingIssuer) Upload(localPath, remotePath string) error {
	_, err := p.UploadWithDigest(context.Background(), localPath, remotePath)
	return err
}

func (p *sessionDyingIssuer) UploadContext(ctx context.Context, localPath, remotePath string) error {
	_, err := p.UploadWithDigest(ctx, localPath, remotePath)
	return err
}

func multiSessionContentKeys(keys []string) map[string]bool {
	out := map[string]bool{}
	for _, k := range keys {
		if strings.Contains(k, "/"+snapshotFilesDir+"/") {
			out[k] = true
		}
	}
	return out
}

func multiSessionSorted(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// #13538: a first backup larger than one storage session window converges
// across runs. Run 1 loses its session partway; run 2 (new job, new session,
// new issued id) takes over run 1's snapshot from its journal and uploads
// only what run 1 did not.
func TestBrokeredRun_SessionLostMidUploadNextRunUploadsOnlyTheRemainder(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	fastUploadRetries(t)
	const total, stored = 8, 3
	src := t.TempDir()
	want := map[string]string{}
	for i := range total {
		name := fmt.Sprintf("f%02d.txt", i)
		content := fmt.Sprintf("content of file %d", i)
		settledFile(t, src, name, content)
		want[name] = content
	}
	staging := t.TempDir()

	// Run 1: the session dies after `stored` objects.
	issuer1 := newFakeIssuer(brokeredIssuedID)
	p1 := &sessionDyingIssuer{fakeIssuer: issuer1, allowed: stored}
	job1, err := brokeredManager(p1, src, staging, testJobID).RunBackupContext(context.Background(), nil)
	if !errors.Is(err, providers.ErrStorageSessionUnavailable) {
		t.Fatalf("run 1 err = %v, want the session error", err)
	}
	if job1 == nil || job1.Status != jobStatusFailed {
		t.Fatalf("run 1 job = %+v, want failed", job1)
	}
	run1Stored := map[string]bool{}
	for k := range issuer1.backing.files {
		if strings.Contains(k, "/"+snapshotFilesDir+"/") {
			run1Stored[k] = true
		}
	}
	if len(run1Stored) != stored {
		t.Fatalf("run 1 stored %d objects (%v), want %d", len(run1Stored), multiSessionSorted(run1Stored), stored)
	}

	// Run 2: a new job, session and issued id, over the same storage.
	issuer2 := newFakeIssuer(brokeredSecondIssuedID)
	issuer2.backing = issuer1.backing
	issuer2.resume = func(string) (providers.ResumeMode, error) { return providers.ResumeTakeover, nil }
	job2, err := brokeredManager(issuer2, src, staging, brokeredOtherJob).RunBackupContext(context.Background(), nil)
	if err != nil {
		t.Fatalf("run 2: %v", err)
	}
	if job2.Snapshot.ID != brokeredIssuedID {
		t.Fatalf("run 2 snapshot id = %s, want run 1's %s", job2.Snapshot.ID, brokeredIssuedID)
	}
	resumed := false
	for _, e := range issuer2.eventList() {
		resumed = resumed || e == "resume:"+brokeredIssuedID
	}
	if !resumed {
		t.Fatalf("run 2 never resumed run 1's snapshot: %v", issuer2.eventList())
	}
	if issuer2.storedDigests == 0 {
		t.Fatal("takeover reused run 1's entries without reading storage back")
	}

	run2Uploaded := multiSessionContentKeys(issuer2.uploadedKeys())
	if len(run2Uploaded) != total-stored {
		t.Fatalf("run 2 uploaded %d content objects (%v), want only the remaining %d", len(run2Uploaded), multiSessionSorted(run2Uploaded), total-stored)
	}
	for k := range run2Uploaded {
		if run1Stored[k] {
			t.Fatalf("run 2 uploaded %s again although run 1 stored it", k)
		}
	}

	if len(job2.Snapshot.Files) != total {
		t.Fatalf("manifest lists %d files, want %d", len(job2.Snapshot.Files), total)
	}
	for _, f := range job2.Snapshot.Files {
		name := path.Base(f.SourcePath)
		content, ok := want[name]
		if !ok {
			t.Fatalf("unexpected manifest entry %s", f.SourcePath)
		}
		delete(want, name)
		if !strings.HasPrefix(f.BackupPath, path.Join(snapshotRootDir, brokeredIssuedID)+"/") {
			t.Fatalf("%s stored outside run 1's snapshot: %s", name, f.BackupPath)
		}
		if got := digestBytes(issuer1.backing.files[f.BackupPath]).SHA256; got != digestBytes([]byte(content)).SHA256 {
			t.Fatalf("%s: stored bytes do not match the source", name)
		}
	}
	if len(want) != 0 {
		t.Fatalf("files missing from the manifest: %v", want)
	}
	manifestKey := path.Join(snapshotRootDir, brokeredIssuedID, snapshotManifestKey)
	if _, ok := issuer1.backing.files[manifestKey]; !ok {
		t.Fatal("no manifest published under run 1's snapshot id")
	}
}
