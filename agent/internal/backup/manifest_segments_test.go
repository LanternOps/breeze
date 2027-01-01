package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const (
	testThreshold = 1_610_612_736
	testServerCap = 2_147_483_648
)

// readStoredManifest reads a published manifest with the production reader.
// cut is nonzero only for a run that used a smaller part size.
func readStoredManifest(t *testing.T, p providers.BackupProvider, id string, cut int64) ([]byte, string) {
	t.Helper()
	src, err := manifestsource.OpenManifest(p, id, manifestsource.Options{RootDir: t.TempDir(), StagingDir: t.TempDir(), Limits: manifestsource.Limits{PartDecodedBytes: cut}})
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	data, err := io.ReadAll(src)
	if err != nil {
		t.Fatal(err)
	}
	return data, src.Format
}

func storedLogical(t *testing.T, p providers.BackupProvider, id string) []byte {
	t.Helper()
	data, _ := readStoredManifest(t, p, id, 0)
	return data
}

func manifestKeys(files map[string][]byte) (roots, parts []string) {
	for k := range files {
		if isManifestPath(k) {
			roots = append(roots, k)
		} else if strings.Contains(k, "/manifest-parts/") {
			parts = append(parts, k)
		}
	}
	return roots, parts
}

// The four rows of the writer table, for a part of a first backup and for an
// ordinary backup.
func TestManifestFormDecision(t *testing.T) {
	for _, plain := range []bool{false, true} {
		for _, segments := range []bool{true, false} {
			for _, size := range []int64{testThreshold, testThreshold + 1, testServerCap, testServerCap + 1} {
				t.Run(fmt.Sprintf("ordinary=%t/segments=%t/%d", plain, segments, size), func(t *testing.T) {
					s := newSeriesServer(t, 2)
					s.plain, s.segments = plain, segments
					s.limits.logicalSize = func(actual int64) int64 {
						if actual <= 0 {
							t.Error("measured an empty spool")
						}
						return size
					}
					j, err := s.run(t, 10, "")
					if !segments && size > testServerCap {
						requireManifestLimit(t, j, err)
						if roots, parts := manifestKeys(s.store.files); len(roots)+len(parts) != 0 || j.Metadata != nil {
							t.Fatal("published over the server's limit", roots, parts)
						}
						// The checkpoint survives: a retry that fits repeats no upload.
						s.limits.logicalSize = nil
						if j, err = s.run(t, 10, "resume"); err != nil || j.Snapshot == nil {
							t.Fatal(err)
						}
						for name, n := range s.writes {
							if n != 1 {
								t.Fatalf("%s uploaded %d times", name, n)
							}
						}
						return
					}
					if err != nil || j.Snapshot == nil {
						t.Fatal(err)
					}
					want := "single"
					if segments && size > testThreshold {
						want = "v4"
					}
					data, format := readStoredManifest(t, s.store, j.Snapshot.ID, 0)
					var wire Snapshot
					if err := json.Unmarshal(data, &wire); err != nil {
						t.Fatal(err)
					}
					if format != want || len(wire.Files) != 2 || wire.ID != j.Snapshot.ID {
						t.Fatalf("format %s, want %s; %d files", format, want, len(wire.Files))
					}
					marker, err := json.Marshal(j.Metadata)
					if err != nil || want == "v4" && string(marker) != `{"manifestFormatVersion":4}` || want == "single" && j.Metadata != nil {
						t.Fatalf("marker %s %v", marker, err)
					}
					// The attestation names the root, never a part.
					assertObjectsMatchStorage(t, s.store, decodeAttestation(t, j))
				})
			}
		}
	}
}

// Every kind of run refuses before its first upload what it could not publish.
func TestManifestProjectionEveryRun(t *testing.T) {
	setup := map[string]func(*testing.T) *seriesServer{
		"first part": func(t *testing.T) *seriesServer { return newSeriesServer(t, 6) },
		"ordinary full": func(t *testing.T) *seriesServer {
			s := newSeriesServer(t, 6)
			s.plain = true
			return s
		},
		"ordinary with base": func(t *testing.T) *seriesServer {
			s := newSeriesServer(t, 6)
			autoTrial(t, s)
			s.plain = true
			settledFile(t, s.root, "f000", "changed")
			return s
		},
		"comparing part": func(t *testing.T) *seriesServer {
			s := newSeriesServer(t, 6)
			autoTrial(t, s)
			settledFile(t, s.root, "f000", "changed")
			return s
		},
		"later part": func(t *testing.T) *seriesServer {
			s := newSeriesServer(t, 6)
			s.slice(t, 2, "", "objects")
			clear(s.writes)
			return s
		},
	}
	for name, start := range setup {
		t.Run(name, func(t *testing.T) {
			s := start(t)
			s.limits.capBytes = 1000
			j, err := s.run(t, 10, "")
			requireManifestLimit(t, j, err)
			if len(s.writes) != 0 {
				t.Fatalf("uploads before the refusal: %v", s.writes)
			}
			// The same selection is accepted once the session offers the format.
			s.segments = true
			s.limits.threshold = 1
			j, err = s.run(t, 10, "resume")
			if err != nil || j.Snapshot == nil || len(s.writes) == 0 {
				t.Fatalf("refused despite the capability: %v", err)
			}
			if _, format := readStoredManifest(t, s.store, j.Snapshot.ID, 0); format != "v4" {
				t.Fatal(format)
			}
		})
		t.Run(name+"/format limit", func(t *testing.T) {
			s := start(t)
			s.segments = true
			s.limits.totalBytes = 1000
			j, err := s.run(t, 10, "")
			requireFormatLimit(t, j, err)
			if len(s.writes) != 0 {
				t.Fatalf("uploads before the refusal: %v", s.writes)
			}
		})
	}
}

func requireFormatLimit(t *testing.T, j *BackupJob, err error) {
	t.Helper()
	if !errors.Is(err, errManifestOverFormat) || strings.ContainsAny(err.Error(), "\r\n") || !strings.HasPrefix(err.Error(), "manifest_over_format_limit: ") ||
		!strings.Contains(err.Error(), "16 GB") || j == nil || j.Status != jobStatusFailed || j.Snapshot != nil || j.Metadata != nil {
		t.Fatalf("expected the format limit, got %v", err)
	}
}

// An estimate up to 10% over goes on; the closed spool then decides.
func TestManifestLimitAfterProjection(t *testing.T) {
	for _, segments := range []bool{false, true} {
		s := newSeriesServer(t, 2)
		s.plain, s.segments = true, segments
		s.limits.logicalSize = func(int64) int64 { return 1 << 40 }
		j, err := s.run(t, 10, "")
		if segments {
			requireFormatLimit(t, j, err)
		} else {
			requireManifestLimit(t, j, err)
		}
		if roots, parts := manifestKeys(s.store.files); len(s.writes) != 2 || len(roots)+len(parts) != 0 {
			t.Fatal(s.writes, roots, parts)
		}
	}
}

// Later parts and incrementals read a segmented base, a chain can change from
// one object to parts, and the entries match those of a plain chain.
func TestManifestSegmentedChain(t *testing.T) {
	normalize := func(t *testing.T, data []byte) Snapshot {
		var s Snapshot
		if err := json.Unmarshal(data, &s); err != nil {
			t.Fatal(err)
		}
		s.Timestamp = time.Time{}
		if s.Coverage != nil {
			s.Coverage.CaptureStartedAt, s.Coverage.CaptureEndedAt, s.Coverage.CutoffAt = time.Time{}, time.Time{}, nil
		}
		return s
	}
	run := func(t *testing.T, root string, forms []bool) (all []Snapshot) {
		s := newSeriesServer(t, 0)
		s.root = root
		s.limits.threshold = 1
		step := 0
		check := func(j *BackupJob) {
			t.Helper()
			data, format := readStoredManifest(t, s.store, j.Snapshot.ID, 0)
			if (format == "v4") != forms[step] || (j.Metadata != nil) != forms[step] {
				t.Fatalf("step %d: format %s, marker %v", step, format, j.Metadata)
			}
			all = append(all, normalize(t, data))
			step++
		}
		job := func(limit int32, mode string) *BackupJob {
			t.Helper()
			s.segments = forms[step]
			j, err := s.run(t, limit, mode)
			if err != nil || j.Snapshot == nil {
				t.Fatalf("step %d: %v", step, err)
			}
			check(j)
			return j
		}
		promote := func(j *BackupJob) {
			t.Helper()
			if s.promote(t, j) == nil {
				t.Fatalf("step %d rejected: %+v", step-1, j.SeedResult)
			}
		}
		promote(job(2, "")) // first part
		promote(job(10, ""))
		s.next.SliceKind = "reconcile"
		promote(job(10, "")) // closing part
		s.next = newSeriesServer(t, 0).next
		j := job(10, "ordinary") // incremental on the closing part
		if j.ReferencedFiles != 5 || s.writes["f000.gz"] != 1 || s.writes["f004.gz"] != 1 {
			t.Fatalf("%d references, writes %v", j.ReferencedFiles, s.writes)
		}
		s.base, s.att = j.Snapshot.ID, attestationOfStored(t, s.store, j.Snapshot.ID)
		s.baseCount = int64(j.FilesBackedUp)
		s.next.AutoSlice, s.next.SeriesID, s.next.SliceKind = true, nil, "reconcile"
		s.next.BaseSnapshotID, s.next.BaseManifestSHA256 = &s.base, &s.att.ManifestSHA256
		if j = job(10, ""); j.ReferencedFiles != 5 { // comparing part
			t.Fatal(j.ReferencedFiles)
		}
		out := t.TempDir()
		r, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: j.Snapshot.ID, WorkRoot: t.TempDir(), TargetPath: out}, nil)
		if err != nil || r.FilesRestored != 5 {
			t.Fatalf("restore %+v %v", r, err)
		}
		return all
	}
	root := newSeriesServer(t, 5).root
	want := run(t, root, []bool{false, false, false, false, false})
	for _, forms := range [][]bool{
		{true, true, true, true, true},
		{false, true, false, true, true},
		{true, false, true, false, true},
	} {
		t.Run(fmt.Sprint(forms), func(t *testing.T) {
			if got := run(t, root, forms); !reflect.DeepEqual(got, want) {
				t.Fatalf("entries differ\n%+v\n%+v", got, want)
			}
		})
	}
}

// Links need no uploads, so long targets give a document of several full
// parts without a large tree. Only one part may be on disk at a time.
func TestManifestSeveralParts(t *testing.T) {
	const rows = 1200
	for _, seed := range []bool{true, false} {
		t.Run(fmt.Sprintf("seed=%t", seed), func(t *testing.T) {
			m, p, root := checkpointManager(t)
			p.segments = true
			if !seed {
				m.config.Seed = nil
			}
			var dir string
			watch := &partWatcher{checkpointSession: p, seen: func(local, key string) {
				dir = filepath.Dir(local)
				if n, err := filepath.Glob(filepath.Join(dir, "*")); err != nil || len(n) != 1 {
					t.Errorf("%s: %d files in the private folder, %v", key, len(n), err)
				}
				if info, err := os.Stat(local); err != nil || info.Size() > 33<<20 {
					t.Error(info, err)
				}
			}}
			m.config.Provider = watch
			run := &streamRun{result: streamResult{limits: manifestLimits{threshold: 1 << 20}}}
			run.source = func(w *walkSink) error {
				for i := range rows {
					name := fmt.Sprintf("link%05d", i)
					if err := w.add(backupFile{kind: KindSymlink, sourcePath: filepath.Join(root, name), snapshotPath: "path_0/" + name, linkTarget: strings.Repeat("é/", 10<<10) + name}); err != nil {
						return err
					}
				}
				return nil
			}
			j, err := m.runWithPass(t.Context(), nil, run)
			if err != nil || j.Snapshot == nil {
				t.Fatal(err)
			}
			data, format := readStoredManifest(t, p.backing, j.Snapshot.ID, 0)
			var wire Snapshot
			if err := json.Unmarshal(data, &wire); err != nil {
				t.Fatal(err)
			}
			_, parts := manifestKeys(p.backing.files)
			if format != "v4" || len(wire.Files) != rows || len(parts) != (len(data)+32<<20-1)/(32<<20) || len(parts) < 2 {
				t.Fatalf("%s: %d entries, %d parts, %d bytes", format, len(wire.Files), len(parts), len(data))
			}
			if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("private upload folder remains", err)
			}
			assertObjectsMatchStorage(t, p.backing, decodeAttestation(t, j))
		})
	}
}

type partWatcher struct {
	*checkpointSession
	seen func(local, key string)
}

func (p *partWatcher) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if !strings.Contains(key, "/files/") && !strings.HasSuffix(key, "upload.lease") {
		p.seen(local, key)
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

// The retry of one part of a first backup rebuilds the same document, so it
// finds the segments it already stored. A damaged one is replaced, never
// trusted. (An ordinary retry has a new timestamp, so it stores new segments;
// the server collects the ones no root names.)
func TestManifestPartsResume(t *testing.T) {
	const cut = 700
	for _, damage := range []bool{false, true} {
		for lost := 1; ; lost++ {
			s := newSeriesServer(t, 6)
			s.segments, s.losePart = true, lost
			s.limits.threshold, s.limits.partBytes = 1, cut
			j, err := s.run(t, 10, "")
			if err == nil {
				if lost < 4 {
					t.Fatalf("only %d parts", lost-1)
				}
				break
			}
			roots, parts := manifestKeys(s.store.files)
			if j.Snapshot != nil || j.Metadata != nil || len(roots) != 0 || len(parts) != lost {
				t.Fatalf("lost part %d: roots %v, parts %v, %v", lost, roots, parts, err)
			}
			if damage {
				s.store.files[parts[0]] = []byte("damaged")
			}
			s.losePart = 0
			if j, err = s.run(t, 10, "resume"); err != nil || j.Snapshot == nil {
				t.Fatalf("lost part %d: %v", lost, err)
			}
			if _, format := readStoredManifest(t, s.store, j.Snapshot.ID, cut); format != "v4" {
				t.Fatal(format)
			}
			for key, n := range s.partWrites {
				if want := 1; damage && key == parts[0] && n != 2 || (!damage || key != parts[0]) && n != want {
					t.Fatalf("damage=%t: %s uploaded %d times", damage, key, n)
				}
			}
			for name, n := range s.writes {
				if n != 1 {
					t.Fatalf("%s uploaded %d times", name, n)
				}
			}
		}
	}
}

// The root landed but its acknowledgement did not. The next attempt reports
// that snapshot, with the marker.
func TestManifestRootAdoption(t *testing.T) {
	for _, segments := range []bool{true, false} {
		s := newSeriesServer(t, 3)
		s.segments = segments
		s.limits.threshold = 1
		if j, err := s.run(t, 10, "manifest"); err == nil || j.Metadata != nil {
			t.Fatal("expected a lost acknowledgement")
		}
		j, err := s.run(t, 10, "resume")
		if err != nil || j.Snapshot == nil || (j.Metadata != nil) != segments {
			t.Fatalf("segments=%t: marker %v, %v", segments, j.Metadata, err)
		}
		for key, n := range s.partWrites {
			if n != 1 {
				t.Fatal(key, n)
			}
		}
		if s.promote(t, j) == nil {
			t.Fatal("rejected")
		}
	}
}

func TestManifestPartsStopAndDiskFull(t *testing.T) {
	for _, plain := range []bool{false, true} {
		for _, mode := range []string{"stop", "disk"} {
			t.Run(fmt.Sprintf("%s/ordinary=%t", mode, plain), func(t *testing.T) {
				s := newSeriesServer(t, 6)
				s.segments, s.plain = true, plain
				s.limits.threshold, s.limits.partBytes = 1, 700
				full := false
				old := fileSpoolFreeSpace
				t.Cleanup(func() { fileSpoolFreeSpace = old })
				fileSpoolFreeSpace = func(string) (uint64, uint64, error) {
					if full {
						return 0, 1 << 40, nil
					}
					return 1 << 39, 1 << 40, nil
				}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				s.ctx = ctx
				s.onPart = func(ctx context.Context, n int) error {
					if n != 2 {
						return nil
					}
					if mode == "disk" {
						full = true
						return nil
					}
					cancel()
					<-ctx.Done()
					return ctx.Err()
				}
				j, err := s.run(t, 10, "")
				roots, parts := manifestKeys(s.store.files)
				if err == nil || j.Snapshot != nil || j.Metadata != nil || len(roots) != 0 || len(parts) != 2 {
					t.Fatalf("roots %v, parts %v, %v", roots, parts, err)
				}
				if mode == "disk" && (!strings.HasPrefix(err.Error(), "disk_full: ") || !strings.Contains(err.Error(), "nothing was published")) {
					t.Fatal(err)
				}
				if mode == "stop" && j.Status != jobStatusStopped {
					t.Fatal(j.Status, err)
				}
				full, s.onPart, s.ctx = false, nil, nil
				if j, err = s.run(t, 10, "resume"); err != nil || j.Snapshot == nil {
					t.Fatal(err)
				}
				for name, n := range s.writes {
					if n != 1 {
						t.Fatalf("%s uploaded %d times", name, n)
					}
				}
			})
		}
	}
}

// The fallback pass keeps the file list in memory but obeys the same table.
func TestManifestInMemoryPass(t *testing.T) {
	for _, tc := range []struct {
		name     string
		segments bool
		limits   manifestLimits
		format   string
		uploads  int
	}{
		{"single", true, manifestLimits{}, "single", 1},
		{"segmented", true, manifestLimits{threshold: 1, capBytes: 1}, "v4", 1},
		{"projected over", false, manifestLimits{capBytes: 1}, "", 0},
		{"over at publish", false, manifestLimits{logicalSize: func(int64) int64 { return testServerCap + 1 }}, "", 1},
		{"over the format", true, manifestLimits{totalBytes: 1}, "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, p, _ := checkpointManager(t)
			m.config.Seed = nil
			m.limits, p.segments = tc.limits, tc.segments
			j, err := m.runWithPass(t.Context(), nil, nil)
			if n := int(p.puts.Load()); n != tc.uploads {
				t.Fatalf("%d uploads, want %d: %v", n, tc.uploads, err)
			}
			if tc.format == "" {
				if tc.segments {
					requireFormatLimit(t, j, err)
				} else {
					requireManifestLimit(t, j, err)
				}
				if roots, parts := manifestKeys(p.backing.files); len(roots)+len(parts) != 0 {
					t.Fatal(roots, parts)
				}
				return
			}
			if err != nil || j.Snapshot == nil || (j.Metadata != nil) != (tc.format == "v4") {
				t.Fatal(j.Metadata, err)
			}
			data, format := readStoredManifest(t, p.backing, j.Snapshot.ID, 0)
			if format != tc.format || !strings.Contains(string(data), `"files":[{`) {
				t.Fatal(format)
			}
			assertObjectsMatchStorage(t, p.backing, decodeAttestation(t, j))
		})
	}
}

// The exact root text, and the same parts for the same document.
func TestManifestRootSerialization(t *testing.T) {
	doc := []byte(`{"id":"s1","files":[]}` + "\n")
	store := publishSegmented(t, "s1", doc, 0, 10)
	if !reflect.DeepEqual(store, publishSegmented(t, "s1", doc, 0, 10)) {
		t.Fatal("not deterministic")
	}
	var parts []string
	for i, n := range []int{10, 10, 3} {
		for k, b := range store {
			if name, ok := strings.CutPrefix(k, fmt.Sprintf("snapshots/s1/manifest-parts/%06d-", i)); ok {
				if b[3] != 0 || string(b[4:8]) != "\x00\x00\x00\x00" || name != digestBytes(b).SHA256+".bin" {
					t.Fatalf("part %d: header %x under %s", i, b[:10], k)
				}
				parts = append(parts, fmt.Sprintf(`{"ordinal":%d,"bytes":%d,"decodedBytes":%d,"sha256":"%s"}`, i, len(b), n, digestBytes(b).SHA256))
			}
		}
	}
	want := fmt.Sprintf(`{"id":"s1","formatVersion":4,"files":{"encoding":"gzip-snapshot-json-v1","entries":0,"decodedBytes":23,"decodedSha256":"%s","parts":[%s]}}`+"\n", digestBytes(doc).SHA256, strings.Join(parts, ","))
	if got := string(store["snapshots/s1/manifest.json"]); got != want || len(store) != 4 {
		t.Fatalf("got %s want %s", got, want)
	}
}

func TestManifestPartsRefuse(t *testing.T) {
	doc := []byte(`{"id":"s1","files":[]}`)
	for name, tc := range map[string]struct {
		limits manifestLimits
		digest func(*providers.UploadDigest)
		want   string
	}{
		"changed bytes":  {manifestLimits{}, func(d *providers.UploadDigest) { d.SHA256 = strings.Repeat("0", 64) }, "contents changed"},
		"changed size":   {manifestLimits{}, func(d *providers.UploadDigest) { d.Size-- }, "size changed"},
		"part too large": {manifestLimits{storedBytes: 10}, func(*providers.UploadDigest) {}, "more than the 10 a reader accepts"},
	} {
		t.Run(name, func(t *testing.T) {
			f, err := os.Open(createTempFile(t, t.TempDir(), "manifest", string(doc)))
			if err != nil {
				t.Fatal(err)
			}
			defer closeDecisionTest(t, f)
			d := digestBytes(doc)
			tc.digest(&d)
			store, snapshot := vectorStore{}, &Snapshot{ID: "s1"}
			_, err = segmentPublisher{provider: store, limits: tc.limits}.publish(t.Context(), snapshot, f, d, 0)
			if err == nil || !strings.Contains(err.Error(), tc.want) || store["snapshots/s1/manifest.json"] != nil || snapshot.segmented {
				t.Fatal(err)
			}
		})
	}
	// 513 parts cannot be described by any root a reader accepts.
	f, err := os.Open(createTempFile(t, t.TempDir(), "manifest", strings.Repeat("x", segmentMaxParts+1)))
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, f)
	store := vectorStore{}
	if _, err := (segmentPublisher{provider: store, limits: manifestLimits{partBytes: 1}}).publish(t.Context(), &Snapshot{ID: "s1"}, f, digestBytes([]byte(strings.Repeat("x", segmentMaxParts+1))), 0); !errors.Is(err, errManifestOverFormat) || len(store) != 0 {
		t.Fatal(err, len(store))
	}
	// The largest root stays far below the size a reader classifies as one.
	full := manifestRoot{ID: brokeredIssuedID, FormatVersion: 4}
	for i := range segmentMaxParts {
		full.Files.Parts = append(full.Files.Parts, manifestPart{i, segmentMaxStored, segmentPartBytes, strings.Repeat("f", 64)})
	}
	if data, err := full.encode(); err != nil || len(data) > segmentRootBytes/4 {
		t.Fatal(len(data), err)
	}
}

// Before the root is sent, a comparing part that runs out of disk gives way to
// an ordinary backup. Afterwards the root may have landed, so nothing else may
// be published under the same snapshot, whatever the destination answered.
func TestManifestPartsFallBackOnlyBeforeRoot(t *testing.T) {
	for _, sent := range []bool{false, true} {
		t.Run(fmt.Sprintf("sent=%t", sent), func(t *testing.T) {
			s := newSeriesServer(t, 6)
			autoTrial(t, s)
			settledFile(t, s.root, "f000", "changed")
			s.segments = true
			s.limits.threshold, s.limits.partBytes = 1, 700
			clear(s.writes)
			full := false
			old := fileSpoolFreeSpace
			t.Cleanup(func() { fileSpoolFreeSpace = old })
			fileSpoolFreeSpace = func(string) (uint64, uint64, error) {
				if full {
					full = false
					return 0, 1 << 40, nil
				}
				return 1 << 39, 1 << 40, nil
			}
			s.onPart = func(_ context.Context, n int) error {
				full = n == 1 && !sent
				return nil
			}
			if sent {
				s.onRoot = func() error { return fmt.Errorf("destination: %w", extsort.ErrDiskFull) }
			}
			j, err := s.run(t, 10, "resume")
			roots := s.writes[path.Join(snapshotRootDir, fmt.Sprintf("snapshot-20261128T101500Z-%024x", s.attempts), snapshotManifestKey)]
			if sent {
				if err == nil || j.SeedDecline != nil || roots != 1 {
					t.Fatalf("%d roots, %+v, %v", roots, j.SeedDecline, err)
				}
				return
			}
			if err != nil || j.SeedDecline == nil || j.Snapshot == nil || j.Metadata == nil || roots != 1 {
				t.Fatalf("%d roots, %+v, %v", roots, j, err)
			}
			if _, format := readStoredManifest(t, s.store, j.Snapshot.ID, 700); format != "v4" {
				t.Fatal(format)
			}
		})
	}
}

// Cleanup of a stopped run may itself stop halfway. The root goes first, and
// while it remains its parts must remain too.
func TestCleanupRemovesRootBeforeParts(t *testing.T) {
	for _, refused := range []bool{false, true} {
		p := &cleanupStore{vectorStore: publishSegmented(t, "s1", []byte(`{"id":"s1","files":[]}`), 0, 10)}
		p.vectorStore["snapshots/s1/files/a.gz"] = []byte("a")
		if refused {
			p.refuse = "snapshots/s1/manifest.json"
		}
		cleanupSnapshotPrefix(p, "s1")
		if len(p.deleted) == 0 || p.deleted[0] != "snapshots/s1/manifest.json" {
			t.Fatal("wrong order", p.deleted)
		}
		if want := map[bool]int{false: 0, true: 5}[refused]; len(p.vectorStore) != want {
			t.Fatalf("refused=%t: %d objects remain, want %d", refused, len(p.vectorStore), want)
		}
	}
}

type cleanupStore struct {
	vectorStore
	refuse  string
	deleted []string
}

func (s *cleanupStore) Delete(k string) error {
	s.deleted = append(s.deleted, k)
	if k == s.refuse {
		return errors.New("refused")
	}
	return s.vectorStore.Delete(k)
}
