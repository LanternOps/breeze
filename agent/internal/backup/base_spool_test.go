package backup

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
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
