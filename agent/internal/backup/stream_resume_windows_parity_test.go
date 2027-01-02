package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type joinWindowProvider struct {
	*replayDownloads
	mu              sync.Mutex // workers read back at the same time
	granted         map[string]bool
	beforeFirstRead func()
	objects         map[string]providers.UploadDigest
	heads           []string
	reads           []string
}

func (p *joinWindowProvider) PrepareDownloads(keys []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.granted == nil {
		p.granted = map[string]bool{}
	}
	// Large files that still wait are planned again with the next window.
	keys = slices.DeleteFunc(slices.Clone(keys), func(key string) bool { return p.granted[key] })
	for _, key := range keys {
		p.granted[key] = true
	}
	p.replayDownloads.PrepareDownloads(keys)
}

func (p *joinWindowProvider) StoredObjectDigest(_ context.Context, key string) (providers.UploadDigest, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.granted[key] {
		p.t.Errorf("read without a download grant: %s", key)
	}
	if len(p.reads) == 0 {
		p.beforeFirstRead()
	}
	p.reads = append(p.reads, key)
	return p.objects[key], nil
}

func (p *joinWindowProvider) CheckDigests(ctx context.Context, keys []string, proof func(string) (int64, string, string)) (map[string]bool, error) {
	if len(p.heads) == 0 {
		p.beforeFirstRead()
	}
	p.heads = append(p.heads, keys...)
	return p.digestIssuer.CheckDigests(ctx, keys, proof)
}

type joinWindowTrace struct {
	prepared, reads, heads, writes []string
	kinds                          []uploadSlotKind
}

func TestStreamJoinResumeWindows(t *testing.T) {
	for _, seed := range []bool{false, true} {
		t.Run(fmt.Sprintf("seed=%v", seed), func(t *testing.T) {
			j := digestJournal(t)
			var b bytes.Buffer
			enc := json.NewEncoder(&b)
			if err := enc.Encode(j.header); err != nil {
				t.Fatal(err)
			}
			var files []backupFile
			objects := map[string]providers.UploadDigest{}
			n := 2005
			if seed {
				n = 405
			}
			for i := range n + 4 {
				e := digestEntry(j, fmt.Sprintf("%04d", i))
				if !seed && i >= n+2 {
					e.Size = 3 << 30
				}
				objects[e.BackupPath] = providers.UploadDigest{SHA256: e.Checksum, Size: e.Size}
				if i != 3 { // file 3 is new
					rec := journalVerification{BaseGeneration: j.baseGeneration(), VerifiedAt: time.Now().UTC(), StoredObjectCheck: storedCheckNone}
					if seed {
						rec.Upload = &uploadEvidence{"B", abcMD5}
					}
					if err := enc.Encode(journalEntryLine{SnapshotFile: e, Verification: &rec}); err != nil {
						t.Fatal(err)
					}
				}
				if i == 2 { // deleted
					continue
				}
				f := backupFile{sourcePath: e.SourcePath, snapshotPath: "path_0/" + e.SourcePath, size: e.Size, modTime: e.ModTime}
				switch i {
				case 1:
					f.size++ // changed after upload
				case 4:
					f.modTime = f.modTime.Add(time.Hour)
				}
				files = append(files, f)
			}
			if seed {
				// The second root has the original stat. By the time the
				// second HEAD window opens the first visit cleared its proof.
				again := files[1]
				again.snapshotPath = "path_1/" + again.sourcePath
				again.size--
				files = append(files, again)
			}
			run := func(budget int) joinWindowTrace {
				return traceJoinWindows(t, j.header.Identity, b.Bytes(), files, objects, seed, n, budget)
			}
			want := run(0)
			for _, budget := range []int{4096, 8 << 20} {
				got := run(budget)
				if !slices.Equal(got.writes, want.writes) {
					t.Errorf("budget %d changed the evidence write order", budget)
				}
				if !slices.Equal(got.kinds, want.kinds) {
					t.Errorf("budget %d changed resume decisions", budget)
				}
				if !slices.Equal(got.prepared, want.prepared) {
					t.Errorf("budget %d changed prepared download keys", budget)
				}
				if !slices.Equal(got.heads, want.heads) || !slices.Equal(got.reads, want.reads) {
					t.Errorf("budget %d changed HEAD or read-back requests", budget)
				}
			}
		})
	}
}

func traceJoinWindows(t *testing.T, identity string, fixture []byte, files []backupFile, objects map[string]providers.UploadDigest, seed bool, n, budget int) (out joinWindowTrace) {
	dir := t.TempDir()
	path := filepath.Join(dir, "journal")
	if err := os.WriteFile(path, fixture, 0600); err != nil {
		t.Fatal(err)
	}
	w, err := openWalkSpool(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, w)
	var journal *snapshotJournal
	var resumed bool
	if budget == 0 {
		journal, resumed, err = openSnapshotJournalAt(testJournalPath(t, path), identity, time.Hour)
	} else {
		journal, resumed, err = openSpoolingJournal(testJournalPath(t, path), identity, time.Hour, w, budget)
	}
	if err != nil || !resumed {
		t.Fatalf("resume=%v: %v", resumed, err)
	}
	defer journal.Abandon()
	issuer := &digestIssuer{fakeIssuer: newFakeIssuer(journal.snapshotID), t: t, seed: seed, match: true}
	p := &joinWindowProvider{
		replayDownloads: &replayDownloads{digestIssuer: issuer},
		objects:         objects,
		beforeFirstRead: func() {
			// The cursor has already looked past the changed keys. It cannot
			// retract their proofs until their own visits.
			data, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(data, fixture) {
				t.Errorf("lookahead wrote evidence before the first read: %v", err)
			}
		},
	}
	if budget == 0 {
		v := newResumeVerifier(journal, p, journal.snapshotID)
		v.prepareReadBacks(p, files)
		for _, f := range files {
			key := journalLookupKey(f)
			kind := slotUpload
			if e, ok := journal.Lookup(key, f.size, f.modTime); ok {
				reuse, _, err := v.reusable(t.Context(), f, e)
				if err != nil {
					t.Fatal(err)
				}
				if reuse {
					kind = slotResumed
				}
			} else {
				journal.clearVerification(key)
			}
			out.kinds = append(out.kinds, kind)
		}
	} else {
		walk := newWalkSink(w.Dir, budget)
		defer closeDecisionTest(t, walk.sorted)
		for _, f := range files {
			if err := walk.add(f); err != nil {
				t.Fatal(err)
			}
		}
		pass := streamPass{dir: w.Dir, budget: budget, id: journal.snapshotID, provider: p, journal: journal}
		s, err := pass.join(t.Context(), walk, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, s)
		if err := s.emit(t.Context(), func(d fileDecision) error { out.kinds = append(out.kinds, d.kind); return nil }); err != nil {
			t.Fatal(err)
		}
		if journal.current != nil || journal.entries != nil || journal.verifications != nil {
			t.Error("join retained replay state")
		}
	}
	if !seed {
		sizes := []int{n}
		if budget != 0 {
			// The second window holds three small files and the first
			// 3 GiB file. The other 3 GiB file needs a fresh grant.
			sizes = []int{2000, 4, 1}
		}
		var got []int
		for _, batch := range p.batches {
			got = append(got, len(batch))
		}
		if !slices.Equal(got, sizes) {
			t.Fatalf("download batches %v, want %v", got, sizes)
		}
	}
	out.prepared = slices.Concat(p.batches...)
	// Only the order of the decisions and writes is fixed, not that of the reads.
	slices.Sort(p.reads)
	out.heads, out.reads = p.heads, p.reads
	if len(p.heads)+len(p.reads) != n {
		t.Fatalf("heads=%d, reads=%d, want %d matched", len(p.heads), len(p.reads), n)
	}
	// Simulate a crash before uploads. Only changed files lose their proofs.
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(data, fixture) {
		t.Fatal("join rewrote the original journal")
	}
	for raw := range bytes.SplitSeq(data[len(fixture):], []byte{'\n'}) {
		if len(raw) == 0 {
			continue
		}
		var line journalEntryLine
		if err := json.Unmarshal(raw, &line); err != nil {
			t.Fatal(err)
		}
		out.writes = append(out.writes, line.SourcePath)
	}
	disk, err := readJournal(path)
	if err != nil {
		t.Fatal(err)
	}
	for key, entry := range disk.entries {
		proof, ok := disk.verifications[key]
		changed := key == "0001" || key == "0004"
		if ok == changed {
			t.Fatalf("unexpected verification for %q: %v", key, ok)
		}
		if ok && !seed && (proof.StoredObjectCheck == storedCheckOK) != (key != "0002") {
			t.Fatalf("evidence at wrong visit: %s", entry.BackupPath)
		}
	}
	if len(disk.entries) != n+3 {
		t.Fatalf("journal lost entries: %d", len(disk.entries))
	}
	return
}
