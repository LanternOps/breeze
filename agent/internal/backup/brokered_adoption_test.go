package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/systemstate"
)

// Keep the on-disk journal as it was at the interruption, before the
// transport returns and normal error handling can flush or retire it.
type interruptedPublisher struct {
	*fakeIssuer
	point, journal string
	image          []byte
}

func (p *interruptedPublisher) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	root := key == path.Join(snapshotRootDir, p.SnapshotID(), snapshotManifestKey)
	stop := root && (p.point == "before publish" || p.point == "after publish") ||
		p.point == "content" && strings.Contains(key, "/files/")
	if !stop {
		return p.fakeIssuer.UploadWithDigest(ctx, local, key)
	}
	if p.image == nil {
		if p.point != "before publish" {
			if _, err := p.fakeIssuer.UploadWithDigest(ctx, local, key); err != nil {
				return providers.UploadDigest{}, err
			}
		}
		image, err := os.ReadFile(p.journal)
		if err != nil {
			return providers.UploadDigest{}, err
		}
		p.image = image
	}
	return providers.UploadDigest{}, errTestSessionGone
}

func (p *interruptedPublisher) interrupt(t *testing.T, m *BackupManager, point string) {
	t.Helper()
	p.journal = filepath.Join(defaultTestJournal(t), journalFileName(journalIdentity(p, m.config.Paths)))
	p.point = point
	if _, err := m.RunBackupContext(t.Context(), nil); err == nil || p.image == nil {
		t.Fatalf("missed interruption at %s: %v", point, err)
	}
	if err := os.WriteFile(p.journal, p.image, 0600); err != nil {
		t.Fatal(err)
	}
}

// A direct S3 writer can share the brokered writer's journal identity.
type directAdoptionStore struct{ *mockProvider }

func (directAdoptionStore) BackupIdentity() string { return "s3-session|cfg-1" }

func TestBrokeredAdoptionRedelivery(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	fastUploadRetries(t)
	for _, pass := range []string{"streaming", "inmemory"} {
		for _, point := range []string{"rebind", "content", "before publish", "after publish", "torn", "legacy", "compacted", "server takeover", "direct", "replaced", "read only", "same size"} {
			t.Run(pass+"/"+point, func(t *testing.T) {
				t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
				src, stage := t.TempDir(), t.TempDir()
				settledFile(t, src, "changed", "old")
				first := &interruptedPublisher{fakeIssuer: newFakeIssuer(brokeredIssuedID)}
				priorJob := testJobID
				if point == "server takeover" {
					priorJob = brokeredOtherJob
				}
				first.interrupt(t, brokeredManager(first, src, stage, priorJob), "after publish")
				key := path.Join(snapshotRootDir, brokeredIssuedID, snapshotManifestKey)
				old := first.backing.files[key]
				settledFile(t, src, "changed", "tonight")
				settledFile(t, src, "new", "important")
				second := &interruptedPublisher{fakeIssuer: newFakeIssuer(brokeredSecondIssuedID)}
				second.backing = first.backing
				second.resume = func(string) (providers.ResumeMode, error) { return providers.ResumeTakeover, nil }
				m := brokeredManager(second, src, stage, brokeredOtherJob)
				identity := journalIdentity(second, m.config.Paths)
				switch point {
				case "legacy":
					// An older helper wrote the new job ID with the previous
					// digest still present, then stopped before StartAttempt.
					r, err := readJournal(first.journal)
					if err != nil || len(r.header.PublishedObjects) == 0 {
						t.Fatalf("missing first publish: %v", err)
					}
					line, err := json.Marshal(journalHeaderUpdate{HeaderUpdate: journalHeader{
						JobID: brokeredOtherJob, VerifyStoredEntries: true,
						BaseDecided: true, PublishedObjects: r.header.PublishedObjects,
					}})
					if err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(first.journal, append(first.image, append(line, '\n')...), 0600); err != nil {
						t.Fatal(err)
					}
				case "rebind", "compacted", "server takeover", "direct":
					j, resumed, err := openSnapshotJournal(defaultTestJournal(t), identity, journalMaxAge)
					if err != nil || !resumed {
						t.Fatalf("reopen: %v", err)
					}
					if _, err := m.bindBrokeredJournal(t.Context(), j, second, ""); err != nil {
						t.Fatal(err)
					}
					if point == "compacted" {
						for i := range extsort.MaxRuns + 1 {
							if err := j.Record(SnapshotFile{SourcePath: "repeat", Size: int64(i + 1)}); err != nil {
								t.Fatal(err)
							}
						}
					}
					j.Abandon()
				case "torn":
					second.interrupt(t, m, "before publish")
					if err := os.Truncate(second.journal, int64(len(second.image)-8)); err != nil {
						t.Fatal(err)
					}
				case "read only":
					second.resume = func(string) (providers.ResumeMode, error) { return providers.ResumeReadOnlyCompletion, nil }
					job, err := m.RunBackupContext(t.Context(), nil)
					if err == nil || job.Status != jobStatusFailed || job.Snapshot != nil || len(second.uploadedKeys()) != 0 {
						t.Fatalf("foreign read-only result: %+v err=%v", job, err)
					}
					// A new dispatch must not surrender another fresh ID to
					// the same read-only reservation.
					next := newFakeIssuer(brokeredSecondIssuedID)
					next.resume = second.resume
					next.backing = second.backing
					fresh, err := brokeredManager(next, src, stage, testJobID).RunBackupContext(t.Context(), nil)
					if err != nil || fresh.Snapshot == nil || fresh.Snapshot.ID != brokeredSecondIssuedID {
						t.Fatalf("new dispatch: %+v err=%v", fresh, err)
					}
					return
				case "same size":
					second.interrupt(t, m, "after publish")
					data := second.backing.files[key]
					second.backing.files[key] = bytes.Replace(data, []byte("changed"), []byte("another"), 1)
					if bytes.Equal(data, second.backing.files[key]) {
						t.Fatal("did not replace path")
					}
				case "replaced":
					second.interrupt(t, m, "after publish")
					second.backing.files[key] = old
				default:
					second.interrupt(t, m, point)
				}
				// Same-job reissue returns the original ID directly.
				retry := newFakeIssuer(brokeredIssuedID)
				retry.backing = first.backing
				var provider providers.BackupProvider = retry
				if point == "direct" {
					provider = directAdoptionStore{retry.backing}
				}
				ctx := t.Context()
				if point == "compacted" {
					ctx = context.WithValue(ctx, spillBudgetKey{}, 1)
				}
				job, err := brokeredManager(provider, src, stage, brokeredOtherJob).RunBackupContext(ctx, nil)
				if point == "direct" && err == nil {
					if !bytes.Equal(old, retry.backing.files[key]) || job.Snapshot.ID == brokeredIssuedID {
						t.Fatal("direct writer reused brokered reservation")
					}
					key = path.Join(snapshotRootDir, job.Snapshot.ID, snapshotManifestKey)
				}
				if err != nil || job.Status != jobStatusCompleted || job.FilesBackedUp != 2 || job.BytesBackedUp != 16 || bytes.Equal(old, retry.backing.files[key]) {
					t.Fatalf("redelivery: %+v err=%v manifest=%s", job, err, retry.backing.files[key])
				}
				if point == "after publish" && len(retry.uploadedKeys()) != 0 {
					t.Fatalf("published again: %v", retry.uploadedKeys())
				}
				if !bytes.Contains(retry.backing.files[key], []byte("changed")) {
					t.Fatal("missing changed file")
				}
				assertObjectsMatchStorage(t, retry.backing, decodeAttestation(t, job))
			})
		}
	}
}

func TestBrokeredAdoptionStateOnly(t *testing.T) {
	fastUploadRetries(t)
	calls := 0
	stubCollectSystemState(t, func() (*systemstate.SystemStateManifest, string, error) {
		calls++
		dir := t.TempDir()
		createTempFile(t, dir, "services.txt", "svc")
		return &systemstate.SystemStateManifest{Platform: "test", Artifacts: []systemstate.Artifact{{Name: "services", Category: "services", Path: "services.txt", SizeBytes: 3, Checksum: digestBytes([]byte("svc")).SHA256}}}, dir, nil
	})
	manager := func(p providers.BackupProvider) *BackupManager {
		m := brokeredManager(p, "", t.TempDir(), testJobID)
		m.config.Paths = nil
		m.config.SystemStateEnabled = true
		return m
	}
	t.Run("completed", func(t *testing.T) {
		p := newFakeIssuer(brokeredJournalID)
		m := manager(p)
		if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(defaultTestJournal(t), journalFileName(journalIdentity(p, m.config.Paths)))
		if _, err := os.Stat(file); !os.IsNotExist(err) {
			t.Fatalf("completed state journal still present: %v", err)
		}
	})
	calls = 0
	p := &interruptedPublisher{fakeIssuer: newFakeIssuer(brokeredIssuedID)}
	p.interrupt(t, manager(p), "after publish")
	retry := newFakeIssuer(brokeredIssuedID)
	retry.backing = p.backing
	job, err := manager(retry).RunBackupContext(t.Context(), nil)
	if err != nil || calls != 1 || len(retry.uploadedKeys()) != 0 || job.SystemStateManifest == nil {
		t.Fatalf("state recovery calls=%d job=%+v err=%v", calls, job, err)
	}
	assertObjectsMatchStorage(t, retry.backing, decodeAttestation(t, job))
}

func TestBrokeredAdoptionCheckpoint(t *testing.T) {
	for _, kind := range []string{"seed", "reconcile"} {
		t.Run(kind, func(t *testing.T) {
			s := newSeriesServer(t, 5)
			if kind == "reconcile" {
				s.slice(t, 10, "", "")
				s.next.SliceKind = kind
				for _, name := range []string{"f000", "f001", "f002", "f003"} {
					settledFile(t, s.root, name, "updated")
				}
			}
			if _, err := s.run(t, 1, "manifest"); err == nil {
				t.Fatal("expected lost acknowledgement")
			}
			if _, err := s.run(t, 10, "takeover-object"); err == nil {
				t.Fatal("expected interrupted takeover")
			}
			job, err := s.run(t, 10, "redelivery")
			if err != nil || job.Snapshot == nil || job.FilesBackedUp != 5 || job.SeedResult.StopReason == "objects" {
				t.Fatalf("resumed %s: %+v err=%v", kind, job, err)
			}
			if s.writes[path.Join(snapshotRootDir, job.Snapshot.ID, snapshotManifestKey)] != 2 {
				t.Fatal("did not replace the first checkpoint")
			}
			assertObjectsMatchStorage(t, s.store, decodeAttestation(t, job))
		})
	}
}

func TestBrokeredAdoptionSameSeedInputs(t *testing.T) {
	s := newSeriesServer(t, 2)
	if _, err := s.run(t, 10, "manifest"); err == nil {
		t.Fatal("expected lost acknowledgement")
	}
	s.issued = time.Now()
	job, err := s.run(t, 10, "takeover")
	if err != nil || job.Snapshot == nil || job.Snapshot.Coverage.CaptureEndedAt.Before(s.issued) {
		t.Fatalf("takeover reused previous job's capture time: %+v, %v", job, err)
	}
}

// Use the real conditional writer with an in-process control plane and
// object store. The first PUT finds the earlier job's root still present.
func TestBrokeredConditionalManifestReplacement(t *testing.T) {
	for _, tc := range []struct {
		name   string
		sealed bool
		want   string
	}{{"writable", false, "new"}, {"sealed during upload", true, "old"}} {
		t.Run(tc.name, func(t *testing.T) {
			key := path.Join(snapshotRootDir, brokeredIssuedID, snapshotManifestKey)
			stored := "old"
			deletes := 0
			writer := newParallelWriterID(t, headTransport(func(r *http.Request) (*http.Response, error) {
				w := httptest.NewRecorder()
				switch {
				case r.Method == http.MethodPut:
					defer func() { _ = r.Body.Close() }()
					if stored != "" {
						w.WriteHeader(http.StatusPreconditionFailed)
						break
					}
					data, err := io.ReadAll(r.Body)
					if err != nil {
						return nil, err
					}
					stored = string(data)
				case r.Method == http.MethodGet:
					_, _ = w.WriteString(stored)
				case strings.HasSuffix(r.URL.Path, "objects:delete"):
					defer func() { _ = r.Body.Close() }()
					deletes++
					if tc.sealed {
						_ = json.NewEncoder(w).Encode(map[string]any{"denied": []any{map[string]string{"key": key, "code": "reservation_sealed"}}})
					} else {
						stored = ""
						_ = json.NewEncoder(w).Encode(map[string]any{"deleted": []string{key}})
					}
				default:
					return (seedScaleTransport{}).RoundTrip(r)
				}
				return w.Result(), nil
			}), brokeredIssuedID)
			_, err := writer.UploadWithDigest(t.Context(), createTempFile(t, t.TempDir(), "manifest.json", "new"), key)
			if (err != nil) != tc.sealed || stored != tc.want || deletes != 1 {
				t.Fatalf("stored=%q deletes=%d err=%v", stored, deletes, err)
			}
		})
	}
}

// The last upload of a stopped attempt can reach storage after the next
// attempt of the same job looked for it. The third attempt must not take that
// manifest for its own: the second one has already replaced a file.
func TestBrokeredAdoptionLateManifest(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	fastUploadRetries(t)
	src := t.TempDir()
	settledFile(t, src, "a", "old")
	one := &interruptedPublisher{fakeIssuer: newFakeIssuer(brokeredIssuedID)}
	one.interrupt(t, brokeredManager(one, src, "", testJobID), "after publish")
	key := path.Join(snapshotRootDir, brokeredIssuedID, snapshotManifestKey)
	late := one.backing.files[key]
	delete(one.backing.files, key)
	settledFile(t, src, "a", "tonight")
	two := &interruptedPublisher{fakeIssuer: newFakeIssuer(brokeredIssuedID)}
	two.backing = one.backing
	two.interrupt(t, brokeredManager(two, src, "", testJobID), "content")
	one.backing.files[key] = late
	three := newFakeIssuer(brokeredIssuedID)
	three.backing = one.backing
	job, err := brokeredManager(three, src, "", testJobID).RunBackupContext(t.Context(), nil)
	if err != nil || job.BytesBackedUp != int64(len("tonight")) {
		t.Fatalf("adopted the late manifest: %v bytes=%d", err, job.BytesBackedUp)
	}
}
