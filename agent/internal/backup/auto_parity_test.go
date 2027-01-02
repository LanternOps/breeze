package backup

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"runtime/debug"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

// Keep the ordinary reservation and object store. Trace the batch hints,
// digest operations and actual multipart requests as well as every object key.
type autoParityProvider struct {
	*digestIssuer
	writer *storagesession.WriteProvider
}

func (p *autoParityProvider) PrepareUploads(plan []providers.PlannedUpload) {
	p.record(fmt.Sprintf("plan:%q", plan))
}

func (p *autoParityProvider) StoredObjectDigest(ctx context.Context, key string) (providers.UploadDigest, error) {
	p.record("digest:" + key)
	return p.fakeIssuer.StoredObjectDigest(ctx, key)
}

func (p *autoParityProvider) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	switch path.Base(key) {
	case "multipart.gz":
		p.record("upload:" + key)
		return p.writer.UploadWithDigest(ctx, local, key)
	case "unreadable.gz":
		p.record("upload:" + key)
		return providers.UploadDigest{}, &os.PathError{Op: "open", Path: local, Err: os.ErrPermission}
	}
	return p.fakeIssuer.UploadWithDigest(ctx, local, key)
}

func (p *autoParityProvider) RoundTrip(r *http.Request) (*http.Response, error) {
	p.record(fmt.Sprintf("%s %s %d", r.Method, path.Base(r.URL.Path), r.ContentLength))
	// Keep the dedicated transfer active past the nominal ten seconds.
	// Delay the acknowledgement after all byte progress has drained.
	if path.Base(r.URL.Path) == "multipart:complete" {
		select {
		case <-time.After(11 * time.Second):
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
	}
	return (seedScaleTransport{}).RoundTrip(r)
}

type autoParityTrace struct {
	fit                           bool
	calls                         []string
	progress                      []RunProgress
	journal, manifest, job, index []byte
}

func autoParityManager(t *testing.T, root string, p *autoParityProvider) *BackupManager {
	t.Helper()
	m := seedFixtureManager(p, root, privateStreamStage(t, t.TempDir()), "job")
	m.config.CaptureSecurityDescriptors = true
	m.readSecurity = func(file string) ([]byte, error) {
		// Force current references to resolve against different table slots
		// than those attached to the attested base.
		if p.id == brokeredJournalID {
			return []byte("old"), nil
		}
		if filepath.Base(file) == "same" {
			return []byte("different"), nil
		}
		return []byte("shared"), nil
	}
	return m
}

func autoParityDeferred(t *testing.T, m *BackupManager, file string) {
	t.Helper()
	cfg := m.config.Seed
	cfg.Block.SliceMaxSeconds = 10
	state, err := openSeedState(seedStateDir(m.seedJournalForTest, cfg.ConfigID), true)
	if err != nil {
		t.Fatal(err)
	}
	defer state.close()
	// As in a run: the owner is known before its layout gets any state.
	if err := updateSeedInventory(state.config, cfg.Block, nil, nil); err != nil {
		t.Fatal(err)
	}
	layout, release, err := lockInventoryLayout(state.config, cfg.Block.LayoutFingerprint)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, layout)
	defer release()
	if err := writeSeedRecord(layout, "rate.tmp", "rate", seedRates{Deferred: []byte(file)}, false); err != nil {
		t.Fatal(err)
	}
}

// Separate bubbles give both runs the same timestamps, including in
// journal headers and manifest digests. Only the local job ID is random.
func traceAutoParity(t *testing.T, root string, base map[string][]byte, auto bool) (out autoParityTrace) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		p := &autoParityProvider{digestIssuer: &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), t: t, single: "B", multi: "B"}}
		p.backing.files = maps.Clone(base)
		p.writer = newParallelWriterID(t, p, brokeredIssuedID)
		m := autoParityManager(t, root, p)
		id := brokeredJournalID
		att := attestationOfStored(t, p.backing, id)
		m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
		if auto {
			m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &SeedBlock{
				ProtocolVersion: 1, AutoSlice: true, Ordinal: 1, SliceKind: "reconcile",
				LayoutFingerprint: "layout", FilterFingerprint: "filter",
				BaseSnapshotID: &id, BaseManifestSHA256: &att.ManifestSHA256,
				SliceMaxSeconds: 28800, ReserveSeconds: 7200, StopPublishSeconds: 900, LowWaterFraction: 0.1,
			}}
			file := filepath.Join(root, "multipart")
			if _, err := os.Stat(file); err == nil {
				autoParityDeferred(t, m, file)
			}
		}
		m.SetProgressFn(func(f RunProgress) {
			if f.UploadedBytes != nil {
				f.UploadedBytes = new(*f.UploadedBytes)
			}
			out.progress = append(out.progress, f)
		})
		defer setJournalRemoveFnForTest(func(name string) error {
			var err error
			out.journal, err = os.ReadFile(name)
			if err != nil {
				return err
			}
			return os.Remove(name)
		})()
		before := debug.SetMemoryLimit(-1)
		job, err := runStreamingBackup(t.Context(), m, []string{"excluded"}, 128, func(j *BackupJob, runErr error, idx ResultFileIndex) {
			if runErr != nil || j.Snapshot == nil {
				return
			}
			if j.Snapshot.Files != nil || !idx.Spilled() || debug.SetMemoryLimit(-1) != 1<<30 {
				t.Error("expected disk-backed file index and bounded heap")
			}
			var b bytes.Buffer
			if err := idx.WriteJSON(&b); err != nil {
				t.Fatal(err)
			}
			out.index = b.Bytes()
		})
		if err != nil || job.Snapshot == nil {
			t.Fatalf("auto=%t: %v", auto, err)
		}
		if debug.SetMemoryLimit(-1) != before {
			t.Fatal("heap limit leaked")
		}
		out.fit = job.SeedResult != nil && job.SeedResult.Fit
		if p.probes != 0 || p.heads != 0 || p.seed {
			p.record(fmt.Sprintf("digest checks probe=%d heads=%d enabled=%t", p.probes, p.heads, p.seed))
		}
		out.calls = p.eventList()
		out.manifest = p.backing.files[path.Join(snapshotRootDir, brokeredIssuedID, snapshotManifestKey)]
		job.ID = ""
		out.job, err = json.Marshal(job)
		if err != nil {
			t.Fatal(err)
		}
		if len(out.journal) == 0 || len(out.manifest) == 0 || len(out.index) == 0 {
			t.Fatal("missing trace data")
		}
	})
	return
}

func checkAutoParity(t *testing.T, root string, change func(), validate func(*Snapshot, autoParityTrace)) {
	t.Helper()
	testPhaseSpace(t)
	defer setUploadConcurrencyForTest(1)()
	defer SetUploadRetryDelaysForTest(0)()
	p := &autoParityProvider{digestIssuer: &digestIssuer{fakeIssuer: newFakeIssuer(brokeredJournalID), t: t}}
	if _, err := autoParityManager(t, root, p).RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	change()
	want := traceAutoParity(t, root, p.backing.files, false)
	var s Snapshot
	if err := json.Unmarshal(want.manifest, &s); err != nil {
		t.Fatal(err)
	}
	validate(&s, want)
	got := traceAutoParity(t, root, p.backing.files, true)
	if !got.fit || want.fit {
		t.Error("only auto slice must report a fitting incremental")
	}
	if !slices.Equal(got.calls, want.calls) {
		t.Errorf("provider calls %v, want %v", got.calls, want.calls)
	}
	if !reflect.DeepEqual(got.progress, want.progress) {
		for i := range min(len(got.progress), len(want.progress)) {
			if !reflect.DeepEqual(got.progress[i], want.progress[i]) {
				t.Errorf("progress frame %d = %+v, want %+v", i, got.progress[i], want.progress[i])
				break
			}
		}
		if len(got.progress) != len(want.progress) {
			t.Errorf("progress frame count %d, want %d", len(got.progress), len(want.progress))
		}
	}
	for name, pair := range map[string][2][]byte{"manifest": {got.manifest, want.manifest}, "journal": {got.journal, want.journal}, "job": {got.job, want.job}, "file index": {got.index, want.index}} {
		if !bytes.Equal(pair[0], pair[1]) {
			t.Errorf("%s differs (%d bytes, want %d)", name, len(pair[0]), len(pair[1]))
		}
	}
}

func TestAutoSliceParity(t *testing.T) {
	for _, mode := range []string{"unchanged", "light", "multipart", "unreadable"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			if mode == "unchanged" {
				// Cross the low-byte rollover in the commit-order spool.
				for i := range 257 {
					createTempFile(t, root, fmt.Sprintf("file-%03d", i), "x")
				}
			}
			same := settledFile(t, root, "same", "unchanged")
			touched := settledFile(t, root, "touched", "alpha")
			changed := settledFile(t, root, "changed", "before")
			gone := settledFile(t, root, "gone", "old")
			createTempFileIn(t, filepath.Join(root, "before"), "child", "renamed")
			createTempFileIn(t, filepath.Join(root, "excluded"), "child", "excluded")
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			checkAutoParity(t, root, func() {
				switch mode {
				case "light":
					must(os.Remove(gone))
					must(os.Rename(filepath.Join(root, "before"), filepath.Join(root, "after")))
					must(os.WriteFile(changed, []byte("newest"), 0600))
					at := time.Unix(700000000, 0)
					must(os.Chtimes(changed, at, at))
					must(os.Chtimes(touched, at, at))
					createTempFile(t, root, "zero", "")
					// Cross the first worker window so splitting a normal batch
					// into smaller seed batches changes the provider trace.
					for i := range 2 * uploadWindowPerWorker {
						createTempFile(t, root, fmt.Sprintf("batch-%d", i), "more")
					}
					createTempFile(t, root, "placeholder", "offline")
					old := rawWinAttrsFor
					rawWinAttrsFor = func(info os.FileInfo) uint32 {
						if info.Name() == "placeholder" {
							return winAttrRecallOnOpen
						}
						return old(info)
					}
					t.Cleanup(func() { rawWinAttrsFor = old })
				case "unreadable":
					createTempFile(t, root, "unreadable", "content")
				case "multipart":
					// This upload must run alone and cross the writer's real part boundary.
					old := uploadStagedBytesBudget
					uploadStagedBytesBudget = 64 << 20
					t.Cleanup(func() { uploadStagedBytesBudget = old })
					f, err := os.Create(filepath.Join(root, "multipart"))
					must(err)
					must(errors.Join(seedScaleSparse(f, 101<<20), f.Close()))
				}
			}, func(s *Snapshot, tr autoParityTrace) {
				a, b := entryFor(t, s, same), entryFor(t, s, touched)
				if !isReferenceEntry(a, s.ID) || !isReferenceEntry(b, s.ID) || a.SDIndex == b.SDIndex ||
					a.SDIndex == 0 || b.SDIndex == 0 ||
					s.SecurityDescriptors[a.SDIndex-1] != base64.StdEncoding.EncodeToString([]byte("different")) ||
					s.SecurityDescriptors[b.SDIndex-1] != base64.StdEncoding.EncodeToString([]byte("shared")) {
					t.Fatal("missing references or stale permission slots")
				}
				for _, f := range s.Files {
					if filepath.Base(filepath.Dir(f.SourcePath)) == "excluded" {
						t.Fatal("excluded file included")
					}
				}
				switch mode {
				case "unchanged":
					for _, f := range s.Files {
						if f.HasContent() && !isReferenceEntry(f, s.ID) {
							t.Fatal("unexpected upload", f.SourcePath)
						}
					}
				case "light":
					for _, f := range s.Files {
						if f.SourcePath == gone || filepath.Base(filepath.Dir(f.SourcePath)) == "before" {
							t.Fatal("old path retained")
						}
					}
					for _, name := range []string{"zero", "changed", filepath.Join("after", "child")} {
						if isReferenceEntry(entryFor(t, s, filepath.Join(root, name)), s.ID) {
							t.Fatal("unexpected reference", name)
						}
					}
					if !bytes.Contains(tr.job, []byte("cloud placeholder")) || bytes.Contains(tr.manifest, []byte("placeholder")) {
						t.Fatal("cloud placeholder must be skipped with a warning")
					}
				case "unreadable":
					if s.IncompleteFiles != 1 {
						t.Fatal("expected one unreadable file")
					}
				case "multipart":
					if strings.Count(strings.Join(tr.calls, "\n"), "PUT ") != 2 {
						t.Fatalf("expected two parts: %v", tr.calls)
					}
				}
			})
		})
	}
}

func TestAutoSliceParityEmptiedFolder(t *testing.T) {
	root := t.TempDir()
	settledFile(t, root, "unchanged", "data")
	child := createTempFileIn(t, filepath.Join(root, "now-empty"), "child", "old")
	checkAutoParity(t, root, func() {
		if err := os.Remove(child); err != nil {
			t.Fatal(err)
		}
	}, func(s *Snapshot, _ autoParityTrace) {
		for _, f := range s.Files {
			if f.SourcePath == child {
				t.Fatal("deleted child retained")
			}
		}
	})
}
