package backup

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const vectorKey = "snapshots/s1/manifest.json"

type vectorPart struct {
	Key    string `json:"key"`
	Stored []byte `json:"storedBase64"`
}

type vector struct {
	Name    string           `json:"name"`
	Logical []byte           `json:"logicalBase64"`
	Root    []byte           `json:"rootBase64"`
	Parts   []vectorPart     `json:"parts"`
	Limits  map[string]int64 `json:"limits,omitempty"`
	Expect  map[string]any   `json:"expect"`
}

func vectorHash(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }

// segmentVector stores doc with the production writer. alter then damages the
// parts and rebuilds the root around them, so only the damage is wrong.
func segmentVector(t *testing.T, name, doc string, entries, cut int, alter func([]byte) []byte) vector {
	t.Helper()
	raw := []byte(doc)
	v := vector{Name: name, Logical: raw, Parts: []vectorPart{}, Expect: map[string]any{"ok": true, "entries": float64(entries), "decodedSha256": vectorHash(raw)}}
	if cut != 0 {
		v.Limits = map[string]int64{"partDecodedBytes": int64(cut)}
	}
	var head struct{ ID string }
	if err := json.Unmarshal(raw, &head); err != nil {
		t.Fatal(err)
	}
	store := publishSegmented(t, head.ID, raw, entries, int64(cut))
	v.Root = store["snapshots/"+head.ID+"/manifest.json"]
	var root manifestRoot
	if err := json.Unmarshal(v.Root, &root); err != nil {
		t.Fatal(err)
	}
	for i := range root.Files.Parts {
		p := &root.Files.Parts[i]
		stored := store[p.key(head.ID)]
		if alter != nil {
			stored = alter(stored)
			p.Bytes, p.SHA256 = int64(len(stored)), vectorHash(stored)
		}
		v.Parts = append(v.Parts, vectorPart{p.key(head.ID), stored})
	}
	if alter != nil {
		var err error
		if v.Root, err = root.encode(); err != nil {
			t.Fatal(err)
		}
	}
	return v
}

func publishSegmented(t *testing.T, id string, raw []byte, entries int, cut int64) vectorStore {
	t.Helper()
	name := filepath.Join(t.TempDir(), "manifest")
	if err := os.WriteFile(name, raw, 0600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, f)
	store := vectorStore{}
	snapshot := &Snapshot{ID: id}
	obj, err := segmentPublisher{provider: store, limits: manifestLimits{partBytes: cut}}.publish(t.Context(), snapshot, f, digestBytes(raw), entries)
	if err != nil || !snapshot.segmented {
		t.Fatal(err)
	}
	if root := digestBytes(store[obj.Key]); obj.Role != AttestationRoleManifest || obj.SHA256 != root.SHA256 || obj.Size != root.Size {
		t.Fatalf("recorded %+v", obj)
	}
	return store
}

func makeVectors(t *testing.T) []vector {
	const head = `{"id":"s1","formatVersion":3,"backupIdentity":"device","timestamp":"2026-12-01T00:00:00Z","files":`
	const a = `{"sourcePath":"/a","backupPath":"snapshots/s1/files/a.gz","size":1}`
	const b = `{"sourcePath":"/a","backupPath":"snapshots/s0/files/b.gz","size":1}`
	doc := head + "[" + a + "]}\n"
	one := segmentVector(t, "one", doc, 1, 0, nil)
	three := strings.Replace(doc, "device", "device-name-with-é", 1)
	vs := []vector{one, segmentVector(t, "three", three, 1, strings.Index(three, "é")+1, nil), segmentVector(t, "null", head+"null}\n", 0, 0, nil), segmentVector(t, "duplicate", head+"["+a+","+b+"]}\n", 2, 0, nil)}
	single := one
	single.Name = "single"
	single.Root = one.Logical
	single.Parts = []vectorPart{}
	vs = append(vs, single)
	bad := func(v vector, name, kind string) {
		v.Name = name
		v.Expect = map[string]any{"ok": false, "kind": kind}
		vs = append(vs, v)
	}
	single.Limits = map[string]int64{"singleBytes": 10}
	bad(single, "too_large", "too_large")
	v := one
	v.Name = "v4_ignores_single_limit"
	v.Limits = single.Limits
	vs = append(vs, v)
	// Leave all hashes, sizes and the sum correct. Only the required cut differs.
	v = vs[1]
	v.Limits = map[string]int64{"partDecodedBytes": v.Limits["partDecodedBytes"] + 1}
	bad(v, "short_non_final", "root_invalid")
	v = one
	v.Limits = map[string]int64{"totalDecodedBytes": 10}
	bad(v, "over_limit", "over_limit")
	v = one
	v.Parts = []vectorPart{}
	bad(v, "missing", "segment_missing")
	for _, tc := range []struct {
		name, kind string
		change     func([]byte) []byte
	}{
		{"second_member", "segment_decode", func(b []byte) []byte { return append(b, b...) }},
		{"trailing", "segment_decode", func(b []byte) []byte { return append(b, 0) }},
		{"mtime", "segment_decode", func(b []byte) []byte { b[4] = 1; return b }},
		{"fname", "segment_decode", func(b []byte) []byte {
			b[3] = 8
			return append(append(b[:10:10], 'x', 0), b[10:]...)
		}},
	} {
		bad(segmentVector(t, tc.name, doc, 1, 0, tc.change), tc.name, tc.kind)
	}
	for _, tc := range []struct{ name, kind, from, to string }{
		{"unknown", "root_invalid", `"id"`, `"x":0,"id"`},
		{"duplicate_key", "root_invalid", `"ordinal":0`, `"ordinal":0,"ordinal":0`},
		{"ordinal", "root_invalid", `"ordinal":0`, `"ordinal":1`},
		{"fraction", "root_invalid", `"entries":1`, `"entries":1.0`},
		{"entries", "logical_mismatch", `"entries":1`, `"entries":2`},
		{"logical_digest", "logical_mismatch", vectorHash(one.Logical), strings.Repeat("0", 64)},
	} {
		v = one
		v.Root = bytes.Replace(one.Root, []byte(tc.from), []byte(tc.to), 1)
		bad(v, tc.name, tc.kind)
	}
	// encoding/json repairs the bad byte to U+FFFD. Use that same ID in
	// the object keys so only strict UTF-8 validation rejects the root.
	v = segmentVector(t, "invalid_utf8", strings.ReplaceAll(doc, "s1", "s\uFFFD"), 1, 0, nil)
	v.Root = bytes.Replace(v.Root, []byte("s1"), []byte("s\xff"), 1)
	v.Parts[0].Key = strings.Replace(v.Parts[0].Key, "s1", "s\uFFFD", 1)
	bad(v, "invalid_utf8", "root_invalid")
	v = segmentVector(t, "size", doc, 1, 0, nil)
	v.Parts[0].Stored = append(v.Parts[0].Stored, 0)
	bad(v, "size", "segment_size_mismatch")
	v = segmentVector(t, "digest", doc, 1, 0, nil)
	v.Parts[0].Stored[0] ^= 1
	bad(v, "digest", "segment_digest_mismatch")
	for _, delta := range []int{-1, 1} {
		v = one
		v.Root = bytes.ReplaceAll(one.Root, fmt.Appendf(nil, `"decodedBytes":%d`, len(one.Logical)), fmt.Appendf(nil, `"decodedBytes":%d`, len(one.Logical)+delta))
		bad(v, fmt.Sprintf("decoded_size_%+d", delta), "segment_decode")
	}
	v = vs[1]
	v.Limits = map[string]int64{"partDecodedBytes": v.Limits["partDecodedBytes"], "partCount": 2}
	bad(v, "part_count", "over_limit")
	return vs
}

const vectorFile = "testdata/manifest-v4-vectors.json"

func committedVectors(t *testing.T) []vector {
	t.Helper()
	data, err := os.ReadFile(vectorFile)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) >= 2<<20 {
		t.Fatal("oversized vectors")
	}
	var vs []vector
	if err := json.Unmarshal(data, &vs); err != nil {
		t.Fatal(err)
	}
	return vs
}

func committedVector(t *testing.T, name string) vector {
	t.Helper()
	for _, v := range committedVectors(t) {
		if v.Name == name {
			return v
		}
	}
	t.Fatalf("missing vector %q", name)
	return vector{}
}

func TestManifestVectorGolden(t *testing.T) {
	digestSuffix := regexp.MustCompile(`-[0-9a-f]{64}\.bin$`)
	want := makeVectors(t)
	if os.Getenv("UPDATE_MANIFEST_VECTORS") == "1" {
		data, err := json.MarshalIndent(want, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		data = append(data, '\n')
		if len(data) >= 2<<20 {
			t.Fatal("oversized vectors")
		}
		if err := os.WriteFile(vectorFile, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	got := committedVectors(t)
	if len(got) != len(want) {
		t.Fatalf("got %d vectors, want %d", len(got), len(want))
	}
	for i, w := range want {
		v := got[i]
		if v.Name != w.Name {
			t.Fatalf("vector %d: got %q, want %q", i, v.Name, w.Name)
		}
		t.Run(v.Name, func(t *testing.T) {
			if !bytes.Equal(v.Logical, w.Logical) || !reflect.DeepEqual(v.Limits, w.Limits) || !reflect.DeepEqual(v.Expect, w.Expect) {
				t.Fatal("logical bytes, limits or expectations drifted")
			}
			if len(v.Parts) != len(w.Parts) {
				t.Fatalf("got %d parts, want %d", len(v.Parts), len(w.Parts))
			}
			for j, p := range v.Parts {
				wp := w.Parts[j]
				if digestSuffix.ReplaceAllString(p.Key, "") != digestSuffix.ReplaceAllString(wp.Key, "") {
					t.Fatalf("part %d: unexpected key %q", j, p.Key)
				}
				if !bytes.Equal(decodedVectorPart(t, v.Name, p.Stored), decodedVectorPart(t, w.Name, wp.Stored)) {
					t.Fatalf("part %d: decoded bytes drifted", j)
				}
			}
		})
	}
}

// Undo only damage applied after the root and key were computed.
func originalVectorPart(t *testing.T, name string, stored []byte) []byte {
	t.Helper()
	if len(stored) == 0 {
		t.Fatal("empty part")
	}
	switch name {
	case "size":
		if stored[len(stored)-1] != 0 {
			t.Fatal("missing size corruption")
		}
		return stored[:len(stored)-1]
	case "digest":
		stored = bytes.Clone(stored)
		stored[0] ^= 1
	}
	return stored
}

func decodedVectorPart(t *testing.T, name string, stored []byte) []byte {
	t.Helper()
	gz, err := gzip.NewReader(bytes.NewReader(originalVectorPart(t, name, stored)))
	if err != nil {
		t.Fatal(err)
	}
	// Decode both members of second_member, but ignore the intentional
	// non-gzip suffix of trailing.
	gz.Multistream(name != "trailing")
	decoded, err := io.ReadAll(gz)
	if err := errors.Join(err, gz.Close()); err != nil {
		t.Fatal(err)
	}
	return decoded
}

func TestManifestVectorConsistency(t *testing.T) {
	for _, v := range committedVectors(t) {
		t.Run(v.Name, func(t *testing.T) {
			var root struct {
				ID    string
				Files struct {
					Parts []struct {
						Bytes  int
						SHA256 string
					}
				}
			}
			if v.Name == "single" || v.Name == "too_large" {
				if !bytes.Equal(v.Root, v.Logical) {
					t.Fatal("single root differs from logical bytes")
				}
				return
			}
			if err := json.Unmarshal(v.Root, &root); err != nil {
				t.Fatal(err)
			}
			if v.Name == "missing" {
				if len(root.Files.Parts) != 1 || len(v.Parts) != 0 {
					t.Fatal("expected one missing part")
				}
				return
			}
			if len(root.Files.Parts) != len(v.Parts) {
				t.Fatal("root part count mismatch")
			}
			for i, p := range v.Parts {
				stored := originalVectorPart(t, v.Name, p.Stored)
				hash := vectorHash(stored)
				meta := root.Files.Parts[i]
				if meta.Bytes != len(stored) || meta.SHA256 != hash {
					t.Fatalf("part %d: root size or digest mismatch", i)
				}
				if p.Key != fmt.Sprintf("snapshots/%s/manifest-parts/%06d-%s.bin", root.ID, i, hash) {
					t.Fatalf("part %d: key mismatch", i)
				}
			}
		})
	}
}

type vectorStore map[string][]byte

func (s vectorStore) Download(k, p string) error {
	b, ok := s[k]
	if !ok {
		return providers.ErrObjectNotFound
	}
	return os.WriteFile(p, b, 0600)
}

func (s vectorStore) List(string) ([]string, error) {
	var keys []string
	for k := range s {
		keys = append(keys, k)
	}
	return keys, nil
}

func (s vectorStore) Upload(p, k string) error { b, e := os.ReadFile(p); s[k] = b; return e }

func (s vectorStore) Delete(k string) error { delete(s, k); return nil }

func (v vector) snapshotID() string {
	if len(v.Parts) > 0 {
		return strings.Split(v.Parts[0].Key, "/")[1]
	}
	return "s1"
}
func (v vector) rootKey() string { return "snapshots/" + v.snapshotID() + "/manifest.json" }

func (v vector) store() vectorStore {
	s := vectorStore{v.rootKey(): v.Root}
	for _, p := range v.Parts {
		s[p.Key] = p.Stored
	}
	return s
}

func TestSingleManifestGolden(t *testing.T) { checkManifestReaders(t, committedVectors(t), false) }

func checkManifestReaders(t *testing.T, vectors []vector, segmented bool) {
	t.Helper()
	for _, v := range vectors {
		if v.Name != "duplicate" && v.Name != "one" {
			continue
		}
		t.Run(v.Name, func(t *testing.T) {
			var want Snapshot
			if err := json.Unmarshal(v.Logical, &want); err != nil {
				t.Fatal(err)
			}
			store := v.store()
			if !segmented {
				store = vectorStore{vectorKey: v.Logical}
			}
			for i, f := range want.Files {
				store[f.BackupPath] = []byte{byte('a' + i)}
			}
			root := digestBytes(store[vectorKey])
			att := &BaseAttestation{ManifestKey: vectorKey, ManifestSHA256: root.SHA256, ManifestSize: root.Size}
			base, reason := fetchServerOwnedBase(t.Context(), store, "s1", "device", att)
			if reason != "" || !reflect.DeepEqual(base, &want) {
				t.Fatalf("base %+v %s", base, reason)
			}
			if v.Name == "duplicate" && buildPreviousIndex(base)["/a"].BackupPath != "snapshots/s0/files/b.gz" {
				t.Fatal("last duplicate lost")
			}
			prev, reason := previousManifest(t.Context(), store, "device")
			if reason != "" || !reflect.DeepEqual(prev, &want) {
				t.Fatalf("previous %+v %s", prev, reason)
			}
			list, err := ListSnapshots(store)
			if err != nil || !reflect.DeepEqual(list, []Snapshot{want}) {
				t.Fatalf("list %+v %v", list, err)
			}
			resume, digest, err := fetchPublishedManifestWithDigest(t.Context(), store, "snapshots/s1")
			if err != nil || resume.segmented != segmented {
				t.Fatal("wrong recorded format", err)
			}
			resume.segmented = false
			if !reflect.DeepEqual(resume, &want) || digest != root {
				t.Fatalf("resume %+v %v %v", resume, digest, err)
			}
			report, err := VerifyIntegrity(store, "s1")
			if err != nil || report.Status != "passed" || report.FilesVerified != len(want.Files) || report.FilesSizeOnly != len(want.Files) {
				t.Fatalf("verify %+v %v", report, err)
			}
			vault := vectorStore{}
			manager := VaultManager{vault: vault}
			result, err := manager.syncSnapshotFrom(store, "s1", nil)
			if err != nil || result.FileCount != len(store) || !reflect.DeepEqual(store, vault) {
				t.Fatalf("vault %+v %v", result, err)
			}
			for _, source := range []vectorStore{store, vault} {
				dst := t.TempDir()
				restored, err := RestoreFromSnapshot(source, RestoreConfig{SnapshotID: "s1", WorkRoot: t.TempDir(), TargetPath: dst}, nil)
				if err != nil || restored.FilesRestored != len(want.Files) {
					t.Fatalf("restore %+v %v", restored, err)
				}
				if data, err := os.ReadFile(filepath.Join(dst, "a")); err != nil || string(data) != string(store[want.Files[len(want.Files)-1].BackupPath]) {
					t.Fatalf("restored %q %v", data, err)
				}
			}
		})
	}
}

func TestManifestV4Vectors(t *testing.T) {
	for _, v := range committedVectors(t) {
		t.Run(v.Name, func(t *testing.T) {
			var limits manifestsource.Limits
			data, err := json.Marshal(v.Limits)
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(data, &limits); err != nil {
				t.Fatal(err)
			}
			check := func(kind string) {
				src, err := manifestsource.OpenManifest(v.store(), v.snapshotID(), manifestsource.Options{Limits: limits})
				var got []byte
				if err == nil {
					defer src.Close()
					got, err = io.ReadAll(src)
				}
				if kind != "" {
					if manifestsource.Kind(err) != kind || kind != "too_large" && !errors.Is(err, manifestsource.ErrInvalid) {
						t.Fatalf("want %s, got %v", kind, err)
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				root, err := src.RootDigest()
				if err != nil || !bytes.Equal(got, v.Logical) || root != digestBytes(v.Root) || src.RootKey != v.rootKey() || len(src.SegmentKeys) != len(v.Parts) || vectorHash(got) != v.Expect["decodedSha256"] {
					t.Fatalf("read: %v %q", err, got)
				}
				if (src.Format == "single") != (v.Name == "single") {
					t.Fatal(src.Format)
				}
				for i, p := range v.Parts {
					if src.SegmentKeys[i] != p.Key {
						t.Fatal(p.Key)
					}
				}
			}
			kind, _ := v.Expect["kind"].(string)
			check(kind)
			if v.Name == "three" {
				if len(v.Parts) != 3 {
					t.Fatal(len(v.Parts))
				}
				for _, p := range v.Parts {
					p.Stored[0] ^= 1
					check("segment_digest_mismatch")
					p.Stored[0] ^= 1
				}
			}
		})
	}
}

func TestSegmentedReaders(t *testing.T) { checkManifestReaders(t, committedVectors(t), true) }

// Every reader sees the same entries in a manifest the writer cut as in its
// single-object twin.
func TestWrittenManifestReaders(t *testing.T) { checkManifestReaders(t, makeVectors(t), true) }

func TestMissingSegmentFailsClosed(t *testing.T) {
	v := committedVector(t, "one")
	s := vectorStore{vectorKey: v.Root}
	root := digestBytes(v.Root)
	att := &BaseAttestation{ManifestKey: vectorKey, ManifestSHA256: root.SHA256, ManifestSize: root.Size}
	if got, why := fetchServerOwnedBase(t.Context(), s, "s1", "device", att); got != nil || !strings.Contains(why, "manifest_v4_invalid") {
		t.Errorf("base %v %s", got, why)
	}
	if _, _, err := fetchPublishedManifestWithDigest(t.Context(), s, "snapshots/s1"); !errors.Is(err, manifestsource.ErrInvalid) {
		t.Errorf("resume %v", err)
	}
	if _, err := downloadManifest(s, "s1", t.TempDir()); !errors.Is(err, manifestsource.ErrInvalid) {
		t.Errorf("restore %v", err)
	}
	if r, err := VerifyIntegrity(s, "s1"); err != nil || r.Status != "failed" || !strings.Contains(r.Error, "manifest_v4_invalid") {
		t.Errorf("verify %+v %v", r, err)
	}
}

func TestSegmentedRescan(t *testing.T) {
	v := committedVector(t, "duplicate")
	s := v.store()
	snap, _, m, err := downloadVerifiedManifestRetained(t.Context(), s, "s1", t.TempDir(), nil, func(*SnapshotFile) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	defer m.release()
	clear(s)
	var keys []string
	err = m.rescan(func(f *SnapshotFile) { keys = append(keys, f.BackupPath) })
	if err != nil || len(snap.Files) != 0 || !reflect.DeepEqual(keys, []string{"snapshots/s1/files/a.gz", "snapshots/s0/files/b.gz"}) {
		t.Fatal(keys, err)
	}
}

func TestSegmentedRestoreFailureCode(t *testing.T) {
	v := committedVector(t, "one")
	r, err := RestoreFromSnapshot(vectorStore{vectorKey: v.Root}, RestoreConfig{SnapshotID: "s1", WorkRoot: t.TempDir(), TargetPath: t.TempDir()}, nil)
	if err == nil || r.Code != "manifest_v4_invalid" {
		t.Fatalf("%+v %v", r, err)
	}
}

func TestV4LegacyReadersRejectRoot(t *testing.T) {
	v := committedVector(t, "one")
	dst := filepath.Join(t.TempDir(), "manifest.json")
	if err := os.WriteFile(dst, v.Root, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := decodeSnapshotManifestFile(dst, nil); err == nil || !strings.Contains(err.Error(), `"files" is {, not an array`) {
		t.Fatalf("legacy decoder returned %v", err)
	}
	var snap Snapshot
	err := json.Unmarshal(v.Root, &snap)
	if e, ok := errors.AsType[*json.UnmarshalTypeError](err); !ok || e.Field != "files" {
		t.Fatalf("legacy unmarshal returned %v", err)
	}
}

// A provider with a reduced stand-in for the old 2 GiB ceiling. A legacy
// root must use Download even when the provider also supports bounded reads.
type manifestProbe struct {
	vectorStore
	paths   []string
	rootErr error
	partErr error
}

func (p *manifestProbe) Download(key, dst string) error {
	p.paths = append(p.paths, dst)
	if key == vectorKey && p.rootErr != nil {
		return p.rootErr
	}
	if key != vectorKey && p.partErr != nil {
		return p.partErr
	}
	return p.vectorStore.Download(key, dst)
}
func (p *manifestProbe) DownloadLimited(_ context.Context, key, dst string, limit int64) error {
	if p.partErr == nil && key == vectorKey && limit >= 0 && len(p.vectorStore[key]) > 16 {
		return providers.ErrDownloadLimit
	}
	return p.Download(key, dst)
}

func TestLegacyManifestLocation(t *testing.T) {
	doc := []byte(`{"id":"s1","files":[]}` + strings.Repeat(" ", 1<<20))
	for _, mode := range []string{"restore", "verify", "resume"} {
		t.Run(mode, func(t *testing.T) {
			p := &manifestProbe{vectorStore: vectorStore{vectorKey: doc}}
			dir := t.TempDir()
			switch mode {
			case "restore":
				_, _, m, err := downloadVerifiedManifestRetained(t.Context(), p, "s1", dir, nil, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer m.release()
				got, err := os.ReadFile(m.file.Name())
				if err != nil || len(p.paths) != 1 || !bytes.Equal(got, doc) || m.file.Name() != p.paths[0] || m.source.Root.SHA256 != "" {
					t.Fatal("unexpected retained bytes, file or eager digest", err)
				}
			case "verify":
				_, _, failure, _, err := downloadVerifyManifest(t.Context(), t.Context(), p, "s1", dir, VerifyOptions{}, listReserve)
				if err != nil || failure != "" {
					t.Fatal(failure, err)
				}
			case "resume":
				dir = os.TempDir()
				_, got, err := fetchPublishedManifestWithDigest(t.Context(), p, "snapshots/s1")
				if err != nil || got != digestBytes(doc) {
					t.Fatal(got, err)
				}
			}
			if len(p.paths) != 1 || filepath.Dir(p.paths[0]) != filepath.Clean(dir) {
				t.Fatalf("downloads %q want once under %s", p.paths, dir)
			}
		})
	}
}

func TestLegacyBaseReason(t *testing.T) {
	data := []byte(`{"files":[]}`)
	_, why := fetchServerOwnedBase(t.Context(), vectorStore{vectorKey: data}, "s1", "device", &BaseAttestation{ManifestKey: vectorKey, ManifestSize: 1, ManifestSHA256: "bad"})
	want := fmt.Sprintf("%s: base manifest %s is %d bytes with SHA-256 %s, attested as 1 bytes with bad", BaseFallbackAttestationMismatch, vectorKey, len(data), vectorHash(data))
	if why != want {
		t.Fatalf("got %q want %q", why, want)
	}
}

func TestManifestPartFailures(t *testing.T) {
	for _, mode := range []string{"stall", "budget", "broker", "disk"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)
			p := &manifestProbe{vectorStore: committedVector(t, "one").store(), partErr: errors.New("refused")}
			opts := VerifyOptions{TimeBudget: time.Minute}
			switch mode {
			case "stall":
				p.partErr = &downloadStallError{time.Second, 42, p.partErr}
			case "budget":
				cancel(errVerifyTimeBudget)
			case "disk":
				p.partErr = providers.CheckManifestSpace(t.TempDir(), 1<<62)
			}
			_, _, msg, code, err := downloadVerifyManifest(t.Context(), ctx, p, "s1", t.TempDir(), opts, listReserve)
			want := manifestDownloadError(ctx, opts, p.partErr)
			if mode == "disk" { // this computer's problem: not a failed backup
				want = ""
			}
			if code != "" || isNoRoom(err) != (mode == "disk") || err != nil && mode != "disk" || msg != want {
				t.Errorf("verify %q %q %v want %q", code, msg, err, want)
			}
			r, err := RestoreFromSnapshot(p, RestoreConfig{SnapshotID: "s1", WorkRoot: t.TempDir(), TargetPath: t.TempDir()}, nil)
			if err == nil || r.Code == "manifest_v4_invalid" || !errors.Is(err, p.partErr) || mode == "disk" && !strings.HasPrefix(err.Error(), "disk_full: ") {
				t.Errorf("restore %q %v", r.Code, err)
			}
		})
	}
}

func TestManifestStateUsesJournalTemp(t *testing.T) {
	home, err := providers.ManifestHomeDir()
	want, _ := journalHomeDirFn()
	if err != nil || home != want || filepath.Dir(os.Getenv("HOME")) != filepath.Clean(os.TempDir()) || providers.ManifestDataDir() != filepath.Join(want, "data") {
		t.Fatal("manifest state outside temporary journal home")
	}
}

func TestLegacyWorkDirs(t *testing.T) {
	for _, verify := range []bool{false, true} {
		dir := t.TempDir()
		p := &manifestProbe{vectorStore: vectorStore{vectorKey: []byte(`{"files":[]}`)}}
		if verify {
			_, _, msg, _, err := downloadVerifyManifest(t.Context(), t.Context(), p, "s1", dir, VerifyOptions{}, listReserve)
			if err != nil || msg != "" {
				t.Fatal(msg, err)
			}
		} else if _, err := downloadManifest(p, "s1", dir); err != nil {
			t.Fatal(err)
		}
		if len(p.paths) != 1 || filepath.Dir(p.paths[0]) != dir {
			t.Errorf("verify=%t: downloads %q want under %s", verify, p.paths, dir)
		}
	}
}

// Reuse TestMain's temporary journal home without changing workspace mode
// (that mode is itself under test in this package).
func init() {
	// Also isolate code which consults the environment directly. The actual
	// spool lives under TestMain's auto-cleaned directory.
	home := filepath.Join(os.TempDir(), "backup-home-"+rand.Text())
	for _, key := range []string{"HOME", "USERPROFILE"} {
		if err := os.Setenv(key, home); err != nil {
			panic(err)
		}
	}
	providers.ManifestHomeDir = func() (string, error) { return journalHomeDirFn() }
	providers.ManifestDataDir = func() string {
		home, err := journalHomeDirFn()
		if err != nil || home == "" {
			panic("missing temporary manifest home")
		}
		return filepath.Join(home, "data")
	}
}

func TestSingleRootDiskFull(t *testing.T) {
	p := &manifestProbe{rootErr: syscall.ENOSPC}
	_, err := RestoreFromSnapshot(p, RestoreConfig{SnapshotID: "s1", WorkRoot: t.TempDir(), TargetPath: t.TempDir()}, nil)
	if err == nil || err.Error() != "download manifest: download manifest: "+syscall.ENOSPC.Error() {
		t.Errorf("restore: %v", err)
	}
	_, _, msg, _, err := downloadVerifyManifest(t.Context(), t.Context(), p, "s1", t.TempDir(), VerifyOptions{}, listReserve)
	if !isNoRoom(err) || msg != "" {
		t.Errorf("verify: %q %v", msg, err)
	}
}

func TestSegmentDiskFullMessage(t *testing.T) {
	v := committedVector(t, "one")
	p := &manifestProbe{vectorStore: v.store(), partErr: syscall.ENOSPC}
	_, _, msg, _, err := downloadVerifyManifest(t.Context(), t.Context(), p, "s1", t.TempDir(), VerifyOptions{}, listReserve)
	if msg != "" || !isNoRoom(err) {
		t.Fatalf("verify: %q %v", msg, err)
	}
	if detail := err.Error(); !strings.HasPrefix(detail, "disk_full: ") || !strings.Contains(detail, fmt.Sprintf("needs %d bytes,", len(v.Parts[0].Stored))) || !strings.HasSuffix(detail, "bytes free") {
		t.Errorf("verify: %q", detail)
	}
}

func TestSegmentBaseReason(t *testing.T) {
	v := committedVector(t, "one")
	p := &manifestProbe{vectorStore: v.store(), partErr: errors.New("https://storage.invalid/?secret=private")}
	root := digestBytes(v.Root)
	_, why := fetchServerOwnedBase(t.Context(), p, "s1", "device", &BaseAttestation{ManifestKey: vectorKey, ManifestSHA256: root.SHA256, ManifestSize: root.Size})
	if why != "failed to decode base manifest "+vectorKey+": transport" {
		t.Errorf("unsafe base reason %q", why)
	}
}

func TestInvalidUTF8Vector(t *testing.T) {
	for _, v := range committedVectors(t) {
		if v.Name != "invalid_utf8" {
			continue
		}
		// A decoder that silently repairs invalid UTF-8 must otherwise accept this root.
		store := v.store()
		store[v.rootKey()] = bytes.ToValidUTF8(v.Root, []byte("\uFFFD"))
		src, err := manifestsource.OpenManifest(store, v.snapshotID(), manifestsource.Options{})
		if err != nil {
			t.Fatal(err)
		}
		defer src.Close()
		if src.Format != "v4" {
			t.Fatal(src.Format)
		}
		return
	}
	t.Fatal("missing invalid_utf8")
}
