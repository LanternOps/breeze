package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestCheckpointOrdinaryGolden(t *testing.T) {
	s := &Snapshot{ID: "plain", Size: 1, Files: []SnapshotFile{{SourcePath: "a", BackupPath: "b", Size: 1}}}
	const golden = `{"id":"plain","timestamp":"0001-01-01T00:00:00Z","files":[{"sourcePath":"a","backupPath":"b","size":1,"modTime":"0001-01-01T00:00:00Z"}],"size":1}`
	b, err := json.Marshal(s)
	if err != nil || string(b) != golden {
		t.Fatal(string(b), err)
	}
	var buf bytes.Buffer
	sink, err := newManifestSink(&buf, s)
	if err != nil {
		t.Fatal(err)
	}
	if err := sink.Append(s.Files[0]); err != nil {
		t.Fatal(err)
	}
	if err := sink.Finish(s); err != nil || buf.String() != golden+"\n" {
		t.Fatal(buf.String(), err)
	}
}

type checkpointSession struct {
	*digestIssuer
	limit                    error
	attempted                []byte
	published, active, early atomic.Bool
	fail                     bool
	puts                     atomic.Int32
}

func (p *checkpointSession) BeginSeedPublish() {
	if p.active.Load() {
		p.early.Store(true)
	}
	p.published.Store(true)
}

func (p *checkpointSession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") {
		p.active.Store(true)
		defer p.active.Store(false)
		if p.puts.Add(1) > 1 && p.limit != nil {
			return providers.UploadDigest{}, p.limit
		}
	}
	if path.Base(key) == snapshotManifestKey && p.fail {
		data, err := os.ReadFile(local)
		if err != nil {
			return providers.UploadDigest{}, err
		}
		p.attempted = data
		return providers.UploadDigest{}, errors.New("publish refused")
	}
	return p.fakeIssuer.UploadWithDigest(ctx, local, key)
}

func checkpointManager(t *testing.T) (*BackupManager, *checkpointSession, string) {
	root := t.TempDir()
	createTempFile(t, root, "new", "abc")
	p := &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), t: t, single: "B"}}
	m := seedFixtureManager(p, root, privateStreamStage(t, t.TempDir()), "job")
	series := "series"
	m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &SeedBlock{SeriesID: &series, Ordinal: 1, SliceKind: "seed", LayoutFingerprint: "layout", FilterFingerprint: "filter"}}
	return m, p, root
}

func TestCheckpointBudget(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	for _, limit := range []error{nil, providers.ErrSeedCallsLimit, providers.ErrSeedObjectsLimit} {
		m, p, root := checkpointManager(t)
		createTempFile(t, root, "second", "xyz")
		p.limit = limit
		job, err := m.RunBackupContext(t.Context(), nil)
		if err != nil || job.Snapshot == nil {
			t.Errorf("limit %v: %v", limit, err)
			continue
		}
		data := p.backing.files[path.Join(snapshotRootDir, brokeredIssuedID, snapshotManifestKey)]
		var wire struct {
			CoverageKind string
			Coverage     struct {
				Ordinal           int
				InventoryComplete bool
			}
			Files []SnapshotFile
		}
		want := 2
		if limit != nil {
			want = 1
		}
		if err := json.Unmarshal(data, &wire); err != nil || wire.CoverageKind != "seed_checkpoint" || wire.Coverage.Ordinal != 1 || !wire.Coverage.InventoryComplete || len(wire.Files) != want || !p.published.Load() || p.early.Load() {
			t.Errorf("limit %v: %v %s", limit, err, data)
		}
	}
}

func TestCheckpointPublishFailure(t *testing.T) {
	m, p, _ := checkpointManager(t)
	p.fail = true
	job, err := m.RunBackupContext(t.Context(), nil)
	if err == nil || job.Snapshot != nil || !uploadedSource(p.fakeIssuer, "new") {
		t.Fatal(job, err, p.eventList())
	}
	name := journalFileName(journalIdentity(p, m.config.Paths))
	if _, err := os.Stat(filepath.Join(m.GetStagingDir(), name)); err != nil {
		t.Fatal(err)
	}
}

func TestCheckpointUnavailable(t *testing.T) {
	for _, missing := range []bool{true, false} {
		m, p, root := checkpointManager(t)
		id := brokeredJournalID
		att := seedAttestedBase(t, p.backing, m, id, filepath.Join(root, "new"))
		if missing {
			delete(p.backing.files, att.ManifestKey)
		} else {
			att.ManifestSHA256 = strings.Repeat("a", 64)
		}
		m.config.BaseSnapshotID = &id
		m.config.BaseAttestation = att
		b := m.config.Seed.Block
		b.BaseSnapshotID = &id
		b.BaseManifestSHA256 = &att.ManifestSHA256
		b.Ordinal = 2
		_, err := m.RunBackupContext(t.Context(), nil)
		if err == nil || !strings.Contains(err.Error(), "base_unavailable") || p.puts.Load() != 0 {
			t.Errorf("missing=%t err=%v", missing, err)
		}
	}
}

func TestCheckpointThreeSlices(t *testing.T) {
	m, p, root := checkpointManager(t)
	ids := []string{brokeredJournalID, brokeredIssuedID, "snapshot-20261128T101500Z-333333333333333333333333"}
	for i, name := range []string{"z", "a", "b"} {
		p.id = ids[i]
		if i > 0 {
			att := attestationOfStored(t, p.backing, ids[i-1])
			m.config.BaseSnapshotID = &ids[i-1]
			m.config.BaseAttestation = att
			b := m.config.Seed.Block
			b.BaseSnapshotID = &ids[i-1]
			b.BaseManifestSHA256 = &att.ManifestSHA256
			b.Ordinal = i + 1
		}
		file := createTempFile(t, root, name, "abc")
		run := &streamRun{budget: 128, source: func(w *walkSink) error {
			return w.add(backupFile{sourcePath: file, snapshotPath: "path_0/" + name, size: 3, sd: []byte([]string{"shared", "distinct", "shared"}[i])})
		}}
		job, err := m.runWithPass(t.Context(), nil, run)
		if err != nil {
			t.Fatal(err)
		}
		data := p.backing.files[path.Join(snapshotRootDir, p.id, snapshotManifestKey)]
		var s Snapshot
		if err := json.Unmarshal(data, &s); err != nil {
			t.Fatal(err)
		}
		if len(s.Files) != i+1 || s.Size != int64((i+1)*3) || job.FilesBackedUp != i+1 {
			t.Fatalf("slice %d: %s", i, data)
		}
		if i == 2 && (s.Files[0].SDIndex != 1 || s.Files[1].SDIndex != 2 || s.Files[2].SDIndex != 2 || strings.Join(s.SecurityDescriptors, ",") != "ZGlzdGluY3Q=,c2hhcmVk" || !strings.Contains(s.Files[2].BackupPath, ids[0])) {
			t.Fatal(string(data))
		}
	}
}

func TestCheckpointMerge(t *testing.T) {
	for _, damage := range []string{"", "truncate", "corrupt"} {
		t.Run("base_"+damage, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "spool")
			d := testSpoolAt(t, dir)
			b := baseSpoolOptions{dir: d, budget: 1, checkpoint: true}.builder()
			for _, entry := range []SnapshotFile{
				{SourcePath: "root/x", BackupPath: "z"}, {SourcePath: "root/x", BackupPath: "a"},
				{SourcePath: "root/y", BackupPath: "y2"}, {SourcePath: "root/y", BackupPath: "y1"},
				{SourcePath: "root/sub/test.tmp", BackupPath: "old"},
				{SourcePath: "root/sub/keep", BackupPath: "keep", Size: 5},
				{SourcePath: "root/failed", BackupPath: "safe"},
				{SourcePath: "root/volatile", BackupPath: "safe2"},
				{SourcePath: "root/prior", BackupPath: "prior", Volatile: true},
			} {
				b.keep(&entry)
			}
			base, _, err := b.finish(&Snapshot{ID: "prior", Junctions: []SnapshotJunction{{SourcePath: "root/j", Target: "old"}, {SourcePath: "root/k"}}}, "", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := base.Close(); err != nil {
					t.Error(err)
				}
			}()
			if damage != "" {
				if err := base.entries.Flush(); err != nil {
					t.Fatal(err)
				}
				files, err := os.ReadDir(dir)
				if err != nil || len(files) == 0 {
					t.Fatal(files, err)
				}
				name := filepath.Join(dir, files[0].Name())
				if damage == "truncate" {
					err = os.Truncate(name, 0)
				} else {
					var data []byte
					data, err = os.ReadFile(name)
					if err == nil {
						data[len(data)-1] ^= 1
						err = os.WriteFile(name, data, 0600)
					}
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			var prior string
			for range 2 {
				c := newSeedCheckpoint(d, 128, []string{"root", "root/sub"}, []string{"*.tmp"})
				defer func() {
					if err := c.entries.Close(); err != nil {
						t.Error(err)
					}
				}()
				for _, f := range []SnapshotFile{{SourcePath: "root/y", BackupPath: "new2"}, {SourcePath: "root/y", BackupPath: "new1"}, {SourcePath: "root/volatile", BackupPath: "bad", Volatile: true}, {SourcePath: "root/failed"}} {
					if err := c.add(f, f.BackupPath == ""); err != nil {
						t.Fatal(err)
					}
				}
				s := &Snapshot{Junctions: []SnapshotJunction{{SourcePath: "root/j", Target: "new"}}}
				var buf bytes.Buffer
				sink, err := newManifestSink(&buf, s)
				if err != nil {
					t.Fatal(err)
				}
				err = c.merge(t.Context(), base, s, newSDTable(), sink, &streamResult{})
				if damage != "" {
					if err == nil {
						t.Fatal("accepted damaged base")
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				if err := sink.Finish(s); err != nil {
					t.Fatal(err)
				}
				if prior != "" && buf.String() != prior {
					t.Fatal("republish differs")
				}
				prior = buf.String()
				var wire Snapshot
				if err := json.Unmarshal(buf.Bytes(), &wire); err != nil {
					t.Fatal(err)
				}
				var keys []string
				for _, f := range wire.Files {
					keys = append(keys, f.BackupPath)
				}
				if strings.Join(keys, ",") != "safe,prior,keep,safe2,a,z,new1,new2" || s.Size != 5 || s.VolatileFiles != 1 || s.IncompleteFiles != 0 || len(s.Junctions) != 2 || s.Junctions[0].Target != "new" || c.outcomes != (seedOutcomes{Carried: 6, Replaced: 2, DroppedByFilter: 1}) {
					t.Fatal(keys, s, c.outcomes)
				}
			}
		})
	}
}

func TestCheckpointRetry(t *testing.T) {
	m, p, _ := checkpointManager(t)
	p.fail = true
	if _, err := m.RunBackupContext(t.Context(), nil); err == nil || len(p.attempted) == 0 {
		t.Fatal(err)
	}
	p.fail = false
	if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	data := p.backing.files[path.Join(snapshotRootDir, brokeredIssuedID, snapshotManifestKey)]
	if !bytes.Equal(data, p.attempted) {
		t.Fatalf("retry changed bytes\n%s\n%s", p.attempted, data)
	}
}

func TestCheckpointNoUnmarkedPublish(t *testing.T) {
	m, p, _ := checkpointManager(t)
	s := &Snapshot{ID: brokeredIssuedID, Coverage: &SeedCoverage{}}
	if _, err := publishSnapshotManifest(t.Context(), m.config.Provider, m.GetStagingDir(), newControlRecorder(nil), s); err == nil || manifestPublished(p.fakeIssuer, s.ID) {
		t.Fatal("published checkpoint without coverageKind")
	}
}

func TestCheckpointProjection(t *testing.T) {
	forceSplitVolumes(t)
	const n = 4
	for _, extra := range []uint64{0, 1} {
		w := fileSpool{path: t.TempDir(), seedMerge: true, free: func(name string) (uint64, uint64, error) {
			if name == os.TempDir() {
				return 2 * n * 600, 0, nil
			}
			return projectWorkspaceSpool(n, n, 0) + n*(2*(600+2*128+32)+128+4+600) - extra, 0, nil
		}}
		if err := w.checkProjection(n, n, 0, 0); (extra == 0) != (err == nil) {
			t.Fatal(extra, err)
		}
	}
}

func TestCheckpointUnavailableBeforeDecline(t *testing.T) {
	m, p, root := checkpointManager(t)
	id := brokeredJournalID
	att := seedAttestedBase(t, p.backing, m, id, filepath.Join(root, "new"))
	m.config.BaseSnapshotID = &id
	m.config.BaseAttestation = att
	block := m.config.Seed.Block
	block.BaseSnapshotID = &id
	wrong := strings.Repeat("0", 64)
	block.BaseManifestSHA256 = &wrong
	p.headOnly = true
	_, err := m.RunBackupContext(t.Context(), nil)
	if err == nil || !strings.Contains(err.Error(), "base_unavailable") || p.puts.Load() != 0 {
		t.Fatal("ran full despite mismatched seed digest", err)
	}
}

func TestCheckpointOverlappingExcludes(t *testing.T) {
	m, p, root := checkpointManager(t)
	sub := filepath.Join(root, "sub")
	if err := os.Mkdir(sub, 0700); err != nil {
		t.Fatal(err)
	}
	m.config.Paths = []string{root, sub}
	key := filepath.Join(sub, "keep")
	base := Snapshot{ID: brokeredJournalID, BackupIdentity: m.runBackupIdentity(), Files: []SnapshotFile{
		{SourcePath: "shadow", OriginalPath: key, BackupPath: "outer", SeedRoot: "path_0", Size: 3},
		{SourcePath: key, BackupPath: "inner", SeedRoot: "path_1", Size: 3, CapturedLive: true},
		{SourcePath: filepath.Join(root, "removed.tmp"), BackupPath: "excluded"},
	}}
	storeManifest(t, p.backing, &base)
	att := attestationOfStored(t, p.backing, base.ID)
	m.config.BaseSnapshotID = &base.ID
	m.config.BaseAttestation = att
	block := m.config.Seed.Block
	block.Ordinal = 2
	block.BaseSnapshotID = &base.ID
	block.BaseManifestSHA256 = &att.ManifestSHA256
	run := &streamRun{source: func(*walkSink) error { return nil }}
	job, err := m.runWithPass(t.Context(), []string{"/sub/keep", "*.tmp"}, run)
	if err != nil {
		t.Fatal(err)
	}
	data := p.backing.files[path.Join(snapshotRootDir, p.id, snapshotManifestKey)]
	var s Snapshot
	if err := json.Unmarshal(data, &s); err != nil || len(s.Files) != 1 || s.Files[0].BackupPath != "inner" || !s.Files[0].CapturedLive || s.Files[0].SeedRoot != "path_1" || s.Coverage.RootViews["path_1"] != "live" || job.ReferencedFiles != 1 || run.seed.outcomes.DroppedByFilter != 2 {
		t.Fatal(string(data), err, job)
	}
}

func TestCheckpointInMemoryOverride(t *testing.T) {
	t.Setenv("BREEZE_BACKUP_FILE_PASS", "inmemory")
	m, p, _ := checkpointManager(t)
	if _, err := m.RunBackupContext(t.Context(), nil); err == nil || p.puts.Load() != 0 {
		t.Fatal("seed needs the streaming pass", err)
	}
}

func TestCheckpointIncomplete(t *testing.T) {
	dir := testSpool(t)
	builder := baseSpoolOptions{dir: dir, checkpoint: true}.builder()
	builder.keep(&SnapshotFile{SourcePath: "old", BackupPath: "safe", Size: 7})
	base, _, err := builder.finish(&Snapshot{ID: "base"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := base.Close(); err != nil {
			t.Error(err)
		}
	}()
	c := newSeedCheckpoint(dir, 1, nil, nil)
	defer func() {
		if err := c.entries.Close(); err != nil {
			t.Error(err)
		}
	}()
	if err := c.add(SnapshotFile{SourcePath: "old"}, false); err != nil {
		t.Fatal(err)
	}
	if err := c.add(SnapshotFile{SourcePath: "shadow", OriginalPath: "live"}, true); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	s := &Snapshot{}
	sink, err := newManifestSink(&buf, s)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.merge(t.Context(), base, s, newSDTable(), sink, &streamResult{}); err != nil {
		t.Fatal(err)
	}
	if s.Size != 7 || s.IncompleteFiles != 1 || strings.Join(s.IncompleteFilePaths, ",") != "live" || c.outcomes.Carried != 1 {
		t.Fatal(s, c.outcomes)
	}
}

func TestCheckpointFilteredOnlyCopy(t *testing.T) {
	m, p, root := checkpointManager(t)
	sub := filepath.Join(root, "sub")
	if err := os.Mkdir(sub, 0700); err != nil {
		t.Fatal(err)
	}
	m.config.Paths = []string{root, sub}
	key := createTempFile(t, sub, "keep", "abc")
	base := Snapshot{ID: brokeredJournalID, BackupIdentity: m.runBackupIdentity(), Files: []SnapshotFile{
		{SourcePath: key, BackupPath: "outer", SeedRoot: "path_0", Size: 3},
	}}
	storeManifest(t, p.backing, &base)
	att := attestationOfStored(t, p.backing, base.ID)
	m.config.BaseSnapshotID = &base.ID
	m.config.BaseAttestation = att
	block := m.config.Seed.Block
	block.Ordinal = 2
	block.BaseSnapshotID = &base.ID
	block.BaseManifestSHA256 = &att.ManifestSHA256
	_, err := m.RunBackupContext(t.Context(), []string{"/sub/keep"})
	if err != nil || !uploadedSource(p.fakeIssuer, "keep") {
		t.Fatal(err, p.eventList())
	}
}

func TestCheckpointJournalOverlap(t *testing.T) {
	j := resumeJournal(t)
	e := digestEntry(j, "live")
	e.BackupPath = "snapshots/" + j.snapshotID + "/files/path_0/one.gz"
	e.SeedRoot = "path_0"
	if err := j.recordDigestUpload(e, "B", abcMD5); err != nil {
		t.Fatal(err)
	}
	w, pass, walk := resumeWalk(t, j, []backupFile{{sourcePath: "one", originalPath: "live", size: 3, modTime: e.ModTime}})
	defer pass.journal.Abandon()
	if err := walk.add(backupFile{sourcePath: "two", originalPath: "live", snapshotPath: "path_1/two", size: 3, modTime: e.ModTime}); err != nil {
		t.Fatal(err)
	}
	pass.seed = newSeedCheckpoint(w.Dir, 1, nil, nil)
	defer closeDecisionTest(t, pass.seed.entries)
	pass.provider = &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, seed: true, match: true}
	decisions, err := pass.join(t.Context(), walk, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, decisions)
	var keys []string
	if err := decisions.emit(t.Context(), func(d fileDecision) error { keys = append(keys, d.key); return nil }); err != nil {
		t.Fatal(err)
	}
	if len(keys) != 2 || keys[0] != e.BackupPath || !strings.HasSuffix(keys[1], "/path_1/two.gz") {
		t.Fatal(keys)
	}
}

func TestCheckpointRefreshPermissions(t *testing.T) {
	m, p, root := checkpointManager(t)
	defer setUploadConcurrencyForTest(1)()
	createTempFile(t, root, "second", "xyz")
	p.limit = providers.ErrSeedObjectsLimit
	ids := []string{brokeredJournalID, brokeredIssuedID, "snapshot-20261128T101500Z-333333333333333333333333"}
	for i, id := range ids {
		p.id = id
		if i > 0 {
			att := attestationOfStored(t, p.backing, ids[i-1])
			m.config.BaseSnapshotID = &ids[i-1]
			m.config.BaseAttestation = att
			b := m.config.Seed.Block
			b.BaseSnapshotID, b.BaseManifestSHA256, b.Ordinal = &ids[i-1], &att.ManifestSHA256, i+1
			m.config.CaptureSecurityDescriptors = true
			m.readSecurity = func(string) ([]byte, error) { return []byte{byte(i)}, nil }
		}
		if i == 1 {
			p.limit = nil
			p.puts.Store(1)
		}
		if i == 2 {
			m.config.Seed.Block.SliceKind = "reconcile"
		}
		job, err := m.RunBackupContext(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		var s Snapshot
		if err := json.Unmarshal(p.backing.files[path.Join(snapshotRootDir, id, snapshotManifestKey)], &s); err != nil {
			t.Fatal(err)
		}
		if i > 0 && (len(s.Files) != 2 || job.ReferencedFiles != i || p.puts.Load() != 2 || s.Files[0].SDIndex != 1 || s.Files[1].SDIndex != 1 || strings.Join(s.SecurityDescriptors, ",") != []string{"", "AQ==", "Ag=="}[i]) {
			t.Errorf("slice %d files=%+v table=%v references=%d puts=%d", i, s.Files, s.SecurityDescriptors, job.ReferencedFiles, p.puts.Load())
		}
	}
}

func TestCheckpointPermissionMix(t *testing.T) {
	dir := testSpool(t)
	builder := baseSpoolOptions{dir: dir, checkpoint: true}.builder()
	prior := newFileSDTable()
	c := newSeedCheckpoint(dir, 128, nil, nil)
	defer closeDecisionTest(t, c.entries)
	c.permissions = newFileSDTable()
	c.permissionRows = dir.New(128, walkLess)
	defer closeDecisionTest(t, c.permissionRows)
	stamp := time.Unix(500, 0)
	want := map[string]string{}
	for _, name := range []string{"carried", "changed", "failed", "size", "time", "full", "overflow"} {
		slot := prior.index([]byte(name))
		want[name] = name
		if name == "overflow" {
			slot = 0
			want[name] = ""
		}
		builder.keep(&SnapshotFile{SourcePath: name, BackupPath: "old/" + name, Size: 1, ModTime: stamp, SDIndex: slot})
		row := backupFile{sourcePath: name, size: 1, modTime: stamp, sd: []byte("fresh-" + name)}
		switch name {
		case "carried":
			continue
		case "changed":
			want[name] = string(row.sd)
		case "size":
			row.size++
		case "time":
			row.modTime = stamp.Add(time.Second)
		case "failed":
			row.sd = nil
		case "full", "overflow":
			c.permissions.rawBytes = maxSDBytes
		}
		if err := c.recordPermissions(row); err != nil {
			t.Fatal(err)
		}
	}
	base, _, err := builder.finish(&Snapshot{ID: "base", SecurityDescriptors: prior.encoded()}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, base)
	s := &Snapshot{}
	sink, err := newManifestSink(&bytes.Buffer{}, s)
	if err != nil {
		t.Fatal(err)
	}
	var files []SnapshotFile
	if err := c.merge(t.Context(), base, s, newFileSDTable(), sink, &streamResult{observe: func(f SnapshotFile) { files = append(files, f) }}); err != nil {
		t.Fatal(err)
	}
	table, _ := decodeSecurityDescriptors(s.SecurityDescriptors)
	for _, f := range files {
		got := string(sdBytesAt(table, f.SDIndex))
		if got != want[f.SourcePath] || f.SourcePath == "overflow" && f.SDIndex != -1 {
			t.Errorf("%s: got %q slot %d", f.SourcePath, got, f.SDIndex)
		}
		delete(want, f.SourcePath)
	}
	if len(want) != 0 || c.keptSD != 2 {
		t.Fatal(want, c.keptSD)
	}
}

func TestReconcileInterruptedPermissions(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	m, p, root := checkpointManager(t)
	m.config.CaptureSecurityDescriptors = true
	m.readSecurity = func(string) ([]byte, error) { return []byte("old"), nil }
	if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	base := p.id
	att := attestationOfStored(t, p.backing, base)
	m.config.BaseSnapshotID, m.config.BaseAttestation = &base, att
	b := m.config.Seed.Block
	b.BaseSnapshotID, b.BaseManifestSHA256, b.Ordinal, b.SliceKind = &base, &att.ManifestSHA256, 2, "reconcile"
	p.id = brokeredJournalID
	p.limit = providers.ErrSeedObjectsLimit
	p.puts.Store(0)
	for _, name := range []string{"a", "b"} {
		createTempFile(t, root, name, "data")
	}
	m.readSecurity = func(name string) ([]byte, error) { return []byte(filepath.Base(name)), nil }
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var s Snapshot
	if err := json.Unmarshal(p.backing.files[path.Join(snapshotRootDir, p.id, snapshotManifestKey)], &s); err != nil {
		t.Fatal(err)
	}
	if job.SeedResult.Outcomes.Carried == 0 || s.CoverageKind != checkpointKind {
		t.Fatalf("expected interrupted carry %+v", job.SeedResult)
	}
	table, _ := decodeSecurityDescriptors(s.SecurityDescriptors)
	for _, f := range s.Files {
		if filepath.Base(f.SourcePath) == "new" {
			if got := string(sdBytesAt(table, f.SDIndex)); got != "new" {
				t.Fatalf("carried permissions %q", got)
			}
			return
		}
	}
	t.Fatal("missing carry")
}

func TestCheckpointKeptPermissionsWarning(t *testing.T) {
	for _, kind := range []string{"seed", "reconcile"} {
		t.Run(kind, func(t *testing.T) {
			m, p, _ := checkpointManager(t)
			m.config.CaptureSecurityDescriptors = true
			m.readSecurity = func(string) ([]byte, error) { return []byte("old"), nil }
			if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
				t.Fatal(err)
			}
			base := p.id
			att := attestationOfStored(t, p.backing, base)
			m.config.BaseSnapshotID, m.config.BaseAttestation = &base, att
			b := m.config.Seed.Block
			b.BaseSnapshotID, b.BaseManifestSHA256, b.Ordinal, b.SliceKind = &base, &att.ManifestSHA256, 2, kind
			p.id = brokeredJournalID
			m.readSecurity = func(string) ([]byte, error) { return nil, os.ErrPermission }
			job, err := m.RunBackupContext(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			var s Snapshot
			if err := json.Unmarshal(p.backing.files[path.Join(snapshotRootDir, p.id, snapshotManifestKey)], &s); err != nil {
				t.Fatal(err)
			}
			table, _ := decodeSecurityDescriptors(s.SecurityDescriptors)
			if len(s.Files) != 1 || string(sdBytesAt(table, s.Files[0].SDIndex)) != "old" || !strings.Contains(job.Warning, "1 item kept its earlier permissions") || !strings.Contains(job.Warning, "first: ") {
				t.Errorf("files=%v warning=%s", s.Files, job.Warning)
			}
		})
	}
}

// A prior table can exceed the current file budget. Count the outcome
// after remapping the slot into the new manifest.
func TestCheckpointPermissionFinalLimit(t *testing.T) {
	dir := testSpool(t)
	builder := baseSpoolOptions{dir: dir, checkpoint: true}.builder()
	builder.keep(&SnapshotFile{SourcePath: "dir", Kind: KindDir, SDIndex: 1})
	builder.keep(&SnapshotFile{SourcePath: "old", Kind: KindDir, SDIndex: -1})
	base, _, err := builder.finish(&Snapshot{ID: "base", SecurityDescriptors: []string{strings.Repeat("AAAA", maxSDBytes/3+1)}}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, base)
	c := newSeedCheckpoint(dir, 128, nil, nil)
	defer closeDecisionTest(t, c.entries)
	c.permissions = newFileSDTable()
	c.permissionRows = dir.New(128, walkLess)
	defer closeDecisionTest(t, c.permissionRows)
	if err := c.recordPermissions(backupFile{sourcePath: "dir", kind: KindDir}); err != nil {
		t.Fatal(err)
	}
	s := &Snapshot{}
	sink, err := newManifestSink(&bytes.Buffer{}, s)
	if err != nil {
		t.Fatal(err)
	}
	var report permissionReport
	if err := c.merge(t.Context(), base, s, newSDTable(), sink, &streamResult{observe: report.countMissing}); err != nil {
		t.Fatal(err)
	}
	if c.keptSD != 0 || c.mergeOverflow != 1 || report.overflow != 2 {
		t.Fatalf("kept %d, merge overflow %d, final overflow %d", c.keptSD, c.mergeOverflow, report.overflow)
	}
}

func TestSeedWalkPermissionsAndTotals(t *testing.T) {
	m, p, root := checkpointManager(t)
	m.config.CaptureSecurityDescriptors = true
	m.readSecurity = func(name string) ([]byte, error) { return []byte(filepath.Base(name)), nil }
	for _, name := range []string{"a", "b", "c"} {
		createTempFile(t, root, name, "abc")
	}
	// Reverse the walk order relative to the snapshot table.
	m.config.Paths = []string{filepath.Join(root, "new"), filepath.Join(root, "c"), filepath.Join(root, "b"), filepath.Join(root, "a")}
	job, err := m.runWithPass(t.Context(), nil, &streamRun{budget: 1})
	if err != nil {
		t.Fatal(err)
	}
	var s Snapshot
	if err := json.Unmarshal(p.backing.files[path.Join(snapshotRootDir, p.id, snapshotManifestKey)], &s); err != nil {
		t.Fatal(err)
	}
	if len(s.Files) != 4 || len(s.SecurityDescriptors) != 4 || job.FilesBackedUp != 4 || job.SeedResult.FilesCovered != 4 || job.SeedResult.BytesCovered != 12 || job.ErrorCount != 0 {
		t.Fatalf("manifest=%+v result=%+v", s, job.SeedResult)
	}
	table, warnings := decodeSecurityDescriptors(s.SecurityDescriptors)
	if len(warnings) > 0 {
		t.Fatal(warnings)
	}
	for _, f := range s.Files {
		if got := string(sdBytesAt(table, f.SDIndex)); got != filepath.Base(f.SourcePath) {
			t.Errorf("%s got %q", f.SourcePath, got)
		}
	}
}
