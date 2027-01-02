package backup

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type digestIssuer struct {
	*fakeIssuer
	t                       *testing.T
	probes, heads           int
	identity, single, multi string
	seed, match, headOnly   bool
}

func (p *digestIssuer) BackupIdentity() string {
	if p.identity == "" {
		return "s3-session"
	}
	return p.identity
}
func (p *digestIssuer) DigestCapable() bool { return !p.headOnly }
func (p *digestIssuer) ProbeDigests(context.Context) (string, string, error) {
	p.probes++
	return p.single, p.multi, nil
}
func (p *digestIssuer) EnableDigests(s, m string) error {
	p.seed = s != "" || m != ""
	return nil
}
func (p *digestIssuer) DigestsEnabled() bool { return p.seed }
func (p *digestIssuer) StoredObjectDigest(context.Context, string) (providers.UploadDigest, error) {
	p.t.Fatal("GET during metadata check")
	return providers.UploadDigest{}, nil
}
func (p *digestIssuer) CheckDigests(_ context.Context, keys []string, expected func(string) (int64, string, string)) (map[string]bool, error) {
	p.heads++
	out := map[string]bool{}
	for _, k := range keys {
		n, tier, sum := expected(k)
		if n != 3 || tier != "B" || sum != "kAFQmDzST7DWlj99KOF/cg==" {
			p.t.Fatalf("bad journal evidence %d %s %s", n, tier, sum)
		}
		out[k] = p.match
	}
	return out, nil
}

func digestTestRoot(t *testing.T) *os.Root {
	t.Helper()
	root, err := openStateRoot(privateStreamStage(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })
	return root
}

func TestDigestProbeCache(t *testing.T) {
	dir := digestTestRoot(t)
	now := time.Now()
	p := &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), identity: "dest", single: "B"}
	for _, tc := range []struct {
		day, probes int
		id, reason  string
	}{
		{0, 1, "dest", ""},
		{6, 1, "dest", ""},
		{7, 2, "dest", ""},
		{7, 3, "other", "unsupported_destination"},
	} {
		p.identity = tc.id
		p.seed = false
		if tc.id == "other" {
			p.single = ""
		}
		reason, err := prepareSeedDigests(context.Background(), p, dir, now.Add(time.Duration(tc.day)*24*time.Hour))
		if err != nil || reason != tc.reason || p.probes != tc.probes || p.seed != (reason == "") {
			t.Fatalf("%+v: %q %v probes %d seed %v", tc, reason, err, p.probes, p.seed)
		}
	}
}

func TestDigestJournalResume(t *testing.T) {
	for _, tc := range []struct {
		name                               string
		seed, proof, match, changed, reuse bool
	}{
		{"seed", true, true, true, false, true},
		{"missing", true, false, true, false, false},
		{"mismatch", true, true, false, false, false},
		{"ordinary", false, true, true, false, true},
		{"changed", false, true, true, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			j, _, err := openSnapshotJournal(dir, "dest", journalMaxAge)
			if err != nil {
				t.Fatal(err)
			}
			src := settledFile(t, dir, "src", "abc")
			entry := SnapshotFile{SourcePath: src, BackupPath: "snapshots/" + j.snapshotID + "/files/a", Size: 3, Checksum: digestBytes([]byte("abc")).SHA256, ModTime: time.Now().Add(-time.Hour).UTC()}
			if tc.changed {
				rewriteKeepingStat(t, src, "xyz")
			}
			if tc.proof {
				err = j.recordDigestUpload(entry, "B", "kAFQmDzST7DWlj99KOF/cg==")
			} else {
				err = j.Record(entry)
			}
			if err != nil {
				t.Fatal(err)
			}
			j.Abandon()
			j, resumed, err := openSnapshotJournal(dir, "dest", journalMaxAge)
			if err != nil || !resumed {
				t.Fatal("reopen", err)
			}
			defer j.Abandon()
			j.header.VerifyStoredEntries = true
			p := &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, seed: tc.seed, match: tc.match, headOnly: !tc.seed}
			v := newResumeVerifier(j, p, j.snapshotID)
			if tc.seed {
				v.openSource = forbiddenSource{t}.open
			}
			f := backupFile{sourcePath: src, size: 3, modTime: entry.ModTime}
			v.prepareReadBacks(p, []backupFile{f})
			reuse, checked, err := v.reusable(context.Background(), f, entry)
			if err != nil || !checked || reuse != tc.reuse || tc.reuse && p.heads != 1 {
				t.Fatalf("reuse %v checked %v heads %d err %v", reuse, checked, p.heads, err)
			}
		})
	}
}

func TestDigestWindowDoesNotTransferTrustBetweenEntries(t *testing.T) {
	j, _, err := openSnapshotJournal(t.TempDir(), "dest", journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	p := &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, seed: true, match: true}
	// A stale journal can contain two names for the same key. HEAD for the
	// first receipt cannot establish anything about a different second one.
	var files []backupFile
	for _, src := range []string{"a", "b"} {
		entry := SnapshotFile{SourcePath: src, BackupPath: "snapshots/" + j.snapshotID + "/files/data", Size: 3, Checksum: digestBytes([]byte(src)).SHA256}
		if err := j.recordDigestUpload(entry, "B", "kAFQmDzST7DWlj99KOF/cg=="); err != nil {
			t.Fatal(err)
		}
		files = append(files, backupFile{sourcePath: src, size: 3})
	}
	v := newResumeVerifier(j, p, j.snapshotID)
	v.prepareReadBacks(p, files)
	for i, f := range files {
		p.match = i == 0
		reuse, _, err := v.reusable(t.Context(), f, j.entries[f.sourcePath])
		if err != nil || reuse != p.match {
			t.Fatalf("file %d reused=%v err=%v", i, reuse, err)
		}
	}
}

func (p *digestIssuer) DigestStorageIdentity() string { return p.identity }
func (p *digestIssuer) CanHead() bool                 { return true }
func TestDigestNoIdentityDoesNotShareProbe(t *testing.T) {
	dir := digestTestRoot(t)
	for i, tier := range []string{"A", "B"} {
		p := &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), single: tier}
		if reason, err := prepareSeedDigests(t.Context(), p, dir, time.Now()); err != nil || reason != "" || p.probes != 1 {
			t.Fatalf("destination %d: %s %v probes %d", i, reason, err, p.probes)
		}
	}
}

type failingDigestProbe struct{ *digestIssuer }

func (p failingDigestProbe) ProbeDigests(context.Context) (string, string, error) {
	return "A", "", providers.ErrStorageSessionUnavailable
}

func TestDigestProbeCacheSkipsErrors(t *testing.T) {
	dir, now := digestTestRoot(t), time.Now()
	p := &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), identity: "dest", single: "B"}
	if _, err := prepareSeedDigests(t.Context(), failingDigestProbe{p}, dir, now); err == nil {
		t.Fatal("probe failure ignored")
	}
	for range 2 {
		if reason, err := prepareSeedDigests(t.Context(), p, dir, now); err != nil || reason != "" || p.probes != 1 || !p.seed {
			t.Fatalf("expected one fresh probe then a cached partial result, reason=%q err=%v probes=%d", reason, err, p.probes)
		}
	}
}
