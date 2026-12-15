package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

// Pin both entry selection and attestation fallback before sharing the
// server reader between the in-memory oracle and the spool.
func TestBaseSpoolOracle(t *testing.T) {
	p := newMockProvider()
	s := &Snapshot{ID: "base", BackupIdentity: "mine", Files: []SnapshotFile{
		{SourcePath: "shadow", OriginalPath: "a", BackupPath: "retained"},
		{SourcePath: "a", BackupPath: "fold"},
		{SourcePath: "b", BackupPath: "FOLD"},
		{SourcePath: "c", BackupPath: "first"},
		{SourcePath: "c", BackupPath: "last"},
	}}
	storeManifest(t, p, s)
	att := attestationOfStored(t, p, s.ID)
	got, reason := fetchServerOwnedBase(t.Context(), p, s.ID, "mine", att)
	want := map[string]SnapshotFile{"a": s.Files[0], "c": s.Files[4]}
	if reason != "" || !reflect.DeepEqual(buildPreviousIndex(got), want) {
		t.Fatalf("index %v, reason %q", buildPreviousIndex(got), reason)
	}
	att.ManifestSize++
	if got, reason = fetchServerOwnedBase(t.Context(), p, s.ID, "mine", att); got != nil || !isBaseAttestationFallback(reason) {
		t.Fatalf("bad attestation accepted: %#v %q", got, reason)
	}
}

func TestBaseSpoolParity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "spool")
	cfg := baseSpoolOptions{dir: testSpoolAt(t, path)}
	cases := backupCorpus(t, 39)
	var mixed []SnapshotFile
	for i := range 48 {
		mixed = append(mixed, SnapshotFile{SourcePath: fmt.Sprintf("shadow/%d", i), OriginalPath: fmt.Sprintf("live/%02d", i%18), Size: int64(i), BackupPath: fmt.Sprintf("key/%d", i%32)})
	}
	mixed = append(mixed, SnapshotFile{SourcePath: "a", BackupPath: "KEY/8"}, SnapshotFile{SourcePath: "b", BackupPath: "é"}, SnapshotFile{SourcePath: "c", BackupPath: "e\u0301"}, SnapshotFile{SourcePath: "d", Kind: KindDir})
	cases = append(cases, corpusCase{name: "fold twins, exact repeats and VSS", base: mixed})
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := newMockProvider()
			storeManifest(t, p, &Snapshot{ID: "base", BackupIdentity: "mine", Files: tc.base})
			att := attestationOfStored(t, p, "base")
			prev, reason := fetchServerOwnedBase(t.Context(), p, "base", "mine", att)
			if reason != "" {
				t.Fatal(reason)
			}
			live := filepath.Dir(p.downloadCalls[len(p.downloadCalls)-1].localPath)
			for _, budget := range []int{0, 4096} {
				for _, hash := range []func(string) uint64{nil, func(s string) uint64 { return foldedPathHash(s) & 3 }} {
					cfg.budget, cfg.hash = budget, hash
					spool, why, err := cfg.server(t.Context(), p, "base", "mine", att)
					if err != nil || why != "" {
						t.Fatalf("server: %s %v", why, err)
					}
					if len(tc.base) > 40 && spool.spilled != (budget > 0) {
						t.Fatalf("budget %d spilled %t", budget, spool.spilled)
					}
					checkBaseIndex(t, spool, prev)
					// Staged exactly where the live reader stages, never in the workspace.
					if got := filepath.Dir(p.downloadCalls[len(p.downloadCalls)-1].localPath); got != live || strings.HasPrefix(got, path) {
						t.Fatalf("base download staged in %s, live reader in %s", got, live)
					}
				}
			}
		})
	}
}

func checkBaseIndex(t *testing.T, s *baseSpool, prev *Snapshot) {
	t.Helper()
	if s == nil || s.id != prev.ID || s.count != uint64(len(prev.Files)) {
		t.Fatalf("wrong base metadata: %+v", s)
	}
	// Compare each ordinal before any later consumer can taint the entries again.
	tainted := foldCollidingBackupPaths(prev.Files)
	for i, f := range prev.Files {
		if s.tainted.has(uint64(i)) != tainted[f.BackupPath] {
			t.Fatalf("wrong taint at ordinal %d (%q)", i, f.BackupPath)
		}
	}
	got := map[string]SnapshotFile{}
	var last string
	err := s.Drain(func(f SnapshotFile) error {
		key := journalEntryKey(f)
		if len(got) > 0 && last >= key {
			t.Fatalf("join keys out of order or repeated: %q %q", last, key)
		}
		got[key] = f
		last = key
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	if want := buildPreviousIndex(prev); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestBaseSpoolReaders(t *testing.T) {
	path := filepath.Join(t.TempDir(), "spool")
	cfg := baseSpoolOptions{dir: testSpoolAt(t, path)}
	p := newMockProvider()
	for i, id := range []string{"old", "base", "foreign"} {
		identity := "mine"
		if id == "foreign" {
			identity = "another"
		}
		storeManifest(t, p, &Snapshot{ID: id, BackupIdentity: identity, Timestamp: time.Unix(int64(i), 0), Files: []SnapshotFile{{SourcePath: id, BackupPath: "obj"}}})
	}
	prev, why := previousManifest(t.Context(), p, "mine")
	if why != "" {
		t.Fatal(why)
	}
	s, why, err := cfg.legacy(t.Context(), p, "mine")
	if why != "" || err != nil {
		t.Fatalf("legacy: %s %v", why, err)
	}
	checkBaseIndex(t, s, prev)
	att := attestationOfStored(t, p, "base")
	bad := *att
	bad.ManifestSize++
	for _, tc := range []struct {
		id  string
		att *BaseAttestation
	}{{"base", nil}, {"foreign", attestationOfStored(t, p, "foreign")}, {"base", &bad}, {"base", attestationOfStored(t, p, "old")}} {
		_, want := fetchServerOwnedBase(t.Context(), p, tc.id, "mine", tc.att)
		s, why, err := cfg.server(t.Context(), p, tc.id, "mine", tc.att)
		if err != nil || s != nil || why != want || why == "" {
			t.Fatalf("%s: %v %q %v want %q", tc.id, s, why, err, want)
		}
	}
	p.files[att.ManifestKey] = []byte("{")
	if s, why, err := cfg.legacy(t.Context(), p, "mine"); err != nil || s != nil || why == "" {
		t.Fatalf("bad legacy: %v %q %v", s, why, err)
	}
	for _, v := range committedVectors(t) {
		if v.Name != "duplicate" {
			continue
		}
		root := digestBytes(v.Root)
		att := &BaseAttestation{ManifestKey: v.rootKey(), ManifestSHA256: root.SHA256, ManifestSize: root.Size}
		var want Snapshot
		if err := json.Unmarshal(v.Logical, &want); err != nil {
			t.Fatal(err)
		}
		s, why, err := cfg.server(t.Context(), v.store(), want.ID, want.BackupIdentity, att)
		if err != nil || why != "" {
			t.Fatalf("v4: %s %v", why, err)
		}
		checkBaseIndex(t, s, &want)
	}
}

func TestBaseSpoolRepeatedFiles(t *testing.T) {
	for _, reset := range []string{"[]", "null"} {
		t.Run("invalid before "+reset, func(t *testing.T) {
			cfg := baseSpoolOptions{dir: testSpool(t), budget: 1}
			p := newMockProvider()
			p.files["snapshots/base/manifest.json"] = []byte(`{"id":"base","backupIdentity":"mine","files":[{}],"files":[{"size":"bad"}],"files":` + reset + `,"files":[{"sourcePath":"last"}]}`)
			att := attestationOfStored(t, p, "base")
			prev, want := fetchServerOwnedBase(t.Context(), p, "base", "mine", att)
			if prev != nil || want == "" {
				t.Fatal("legacy reader accepted invalid size")
			}
			s, why, err := cfg.server(t.Context(), p, "base", "mine", att)
			if s != nil || why != want || err != nil {
				t.Fatalf("got base=%t reason=%q err=%v, want fallback %q", s != nil, why, err, want)
			}
		})
	}

	const first = `{"id":"base","backupIdentity":"mine","files":[{"sourcePath":"a","size":1},{"sourcePath":"b","size":2}],"Files":`
	for _, tc := range []struct{ name, second string }{
		{"null", "null"}, {"empty", "[]"}, {"replace", `[{"sourcePath":"c","size":3}]`},
		{"reuse", `[{"sourcePath":"d"}]`},
		{"reuse after shorter", `[{"size":4}],"files":[{"sourcePath":"d"},{"sourcePath":"e"}]`},
		{"reset", `null,"files":[{"sourcePath":"c"}]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := baseSpoolOptions{dir: testSpool(t), budget: 1}
			p := newMockProvider()
			p.files["snapshots/base/manifest.json"] = []byte(first + tc.second + "}")
			prev, reason := previousManifest(t.Context(), p, "mine")
			if reason != "" {
				t.Fatal(reason)
			}
			att := attestationOfStored(t, p, "base")
			for _, server := range []bool{false, true} {
				var s *baseSpool
				var why string
				var err error
				if server {
					s, why, err = cfg.server(t.Context(), p, "base", "mine", att)
				} else {
					s, why, err = cfg.legacy(t.Context(), p, "mine")
				}
				if why != "" || err != nil {
					t.Fatalf("server=%t: %q %v", server, why, err)
				}
				checkBaseIndex(t, s, prev)
			}
		})
	}
}

type changingBaseProvider struct {
	*mockProvider
	again bool
}

func (p *changingBaseProvider) Download(key, dst string) error {
	n := len(p.downloadCalls)
	if n == 1 || n == 3 && p.again {
		p.files[key] = fmt.Appendf(nil, `{"id":"base","backupIdentity":"mine","files":[{"sourcePath":"after%d"}]}`, n)
	}
	return p.mockProvider.Download(key, dst)
}

func TestBaseSpoolReselectsOnce(t *testing.T) {
	cfg := baseSpoolOptions{dir: testSpool(t), budget: 1}
	for _, again := range []bool{false, true} {
		p := &changingBaseProvider{newMockProvider(), again}
		storeManifest(t, p.mockProvider, &Snapshot{ID: "base", BackupIdentity: "mine", Files: []SnapshotFile{{SourcePath: "before"}}})
		s, why, err := cfg.legacy(t.Context(), p, "mine")
		if err != nil || len(p.downloadCalls) != 4 {
			t.Fatalf("downloads=%d why=%q err=%v", len(p.downloadCalls), why, err)
		}
		if again {
			if s != nil || !strings.HasPrefix(why, "failed to list previous snapshots: failed to download manifest snapshots/base/manifest.json: ") {
				t.Fatalf("unstable: %v %q", s, why)
			}
			continue
		}
		checkBaseIndex(t, s, &Snapshot{ID: "base", Files: []SnapshotFile{{SourcePath: "after1"}}})
	}
}

func TestBaseSpoolLegacyReasons(t *testing.T) {
	cfg := baseSpoolOptions{dir: testSpool(t)}
	for _, tc := range []struct {
		name           string
		list, download error
	}{
		{"list", errors.New("list failed"), nil}, {"download", nil, errors.New("download failed")}, {"decode", nil, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newMockProvider()
			p.listErr, p.downloadErr = tc.list, tc.download
			keys := []string{"snapshots/a/manifest.json", "snapshots/b/manifest.json", "snapshots/c/manifest.json", "snapshots/d/manifest.json"}
			p.listResult[snapshotRootDir] = keys
			p.files[keys[0]] = []byte("{")
			p.files[keys[1]] = []byte(`{"files":[`)
			p.files[keys[2]] = []byte(`{"files":[{},{"size":"bad"}]}`)
			p.files[keys[3]] = []byte(`{"files":true}`)
			_, want := previousManifest(t.Context(), p, "mine")
			s, why, err := cfg.legacy(t.Context(), p, "mine")
			if s != nil || err != nil || why != want || why == "" {
				t.Fatalf("got %v %q %v, want %q", s, why, err, want)
			}
		})
	}
}

func TestBaseSpoolLegacyWriteFailure(t *testing.T) {
	for _, full := range []bool{false, true} {
		path := filepath.Join(t.TempDir(), "spool")
		if _, err := TrustedStateDir(path); err != nil {
			t.Fatal(err)
		}
		dir, err := extsort.OpenWithFreeSpace(path, func(string) (uint64, uint64, error) {
			if full {
				return 0, 1 << 32, nil
			}
			return 0, 0, errors.New("statfs failed")
		})
		if err != nil {
			t.Fatal(err)
		}
		p := newMockProvider()
		storeManifest(t, p, &Snapshot{ID: "base", BackupIdentity: "mine", Files: []SnapshotFile{{SourcePath: "a"}}})
		cfg := baseSpoolOptions{dir: dir, budget: 1}
		check := func(s *baseSpool, why string, err error) {
			t.Helper()
			if s != nil || full && (!errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ")) || !full && (why == "" || err != nil) {
				t.Errorf("full=%t got %v %q %v", full, s, why, err)
			}
		}
		check(cfg.legacy(t.Context(), p, "mine"))
		s, why, err := cfg.server(t.Context(), p, "base", "mine", attestationOfStored(t, p, "base"))
		check(s, why, err)
		if !full && (why != "base_index_failed: failed to index server-selected base manifest base" || isBaseAttestationFallback(why)) {
			t.Errorf("unexpected indexing fallback %q", why)
		}
		if closeErr := dir.Close(); closeErr != nil {
			t.Fatal(closeErr)
		}
	}
}

func TestBaseSpoolLegacyDiskFull(t *testing.T) {
	p := newMockProvider()
	p.listResult[snapshotRootDir] = []string{"snapshots/base/manifest.json"}
	p.downloadErr = errors.New("disk_full: staging needs 4096 bytes, 0 bytes free")
	s, why, err := (baseSpoolOptions{dir: testSpool(t)}).legacy(t.Context(), p, "mine")
	if s != nil || !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") {
		t.Fatalf("got %v %q %v", s, why, err)
	}
}

func TestBaseSpoolRepeatedFilesPreserveOrdinal(t *testing.T) {
	// Bytewise ordering of little-endian indices puts 256 before 1.
	p := newMockProvider()
	p.files["snapshots/base/manifest.json"] = []byte(`{"id":"base","backupIdentity":"mine","files":[{}],"files":[{},{"sourcePath":"x","size":1},` + strings.Repeat("{},", 254) + `{"sourcePath":"x","size":256}]}`)
	cfg := baseSpoolOptions{dir: testSpool(t), budget: 4096}
	prev, reason := previousManifest(t.Context(), p, "mine")
	if reason != "" {
		t.Fatal(reason)
	}
	s, why, err := cfg.legacy(t.Context(), p, "mine")
	if err != nil || why != "" {
		t.Fatal(why, err)
	}
	checkBaseIndex(t, s, prev)
}
