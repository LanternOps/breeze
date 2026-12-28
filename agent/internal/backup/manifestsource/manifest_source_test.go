package manifestsource

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type refusingStore struct {
	providers.BackupProvider
	root     []byte
	attempts int
}

func (s *refusingStore) Download(key, dst string) error {
	if strings.HasSuffix(key, "/manifest.json") {
		if s.root == nil {
			return providers.ErrObjectNotFound
		}
		return os.WriteFile(dst, s.root, 0600)
	}
	s.attempts++
	return errors.New("broker refused key")
}

func TestSingleBytes(t *testing.T) {
	for _, doc := range []string{`{"files":[]}`, "{\"formatVersion\":3,\"files\":null}\n", `{"formatVersion":"4","files":[]}`, `{"files":[{"formatVersion":4}]}`, `{"formatVersion":4}` + strings.Repeat(" ", 1<<20)} {
		src, err := OpenManifest(&refusingStore{root: []byte(doc)}, "s1", Options{})
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(src)
		src.Close()
		if err != nil || string(got) != doc || src.Format != "single" {
			t.Fatalf("len %d: %v", len(got), err)
		}
	}
}

func TestRefusedAndInvalid(t *testing.T) {
	const root = `{"id":"s1","formatVersion":4,"files":{"encoding":"gzip-snapshot-json-v1","entries":0,"decodedBytes":1,"decodedSha256":"HASH","parts":[{"ordinal":0,"bytes":30,"decodedBytes":1,"sha256":"HASH"}]}}`
	valid := strings.ReplaceAll(root, "HASH", strings.Repeat("a", 64))
	p := &refusingStore{}
	if _, err := OpenManifest(p, "s1", Options{}); Kind(err) != "not_found" {
		t.Fatal(err)
	}
	for _, tc := range []struct{ from, to string }{
		{`"s1"`, `"s2"`}, {`"entries":0`, `"Entries":0`}, {`"entries":0`, `"entries":null`}, {`"entries":0`, `"entries":0,"entries":0`},
		{`"ordinal":0,`, ""}, {`"bytes":30`, `"bytes":34603009`}, {`"bytes":30`, `"bytes":3e1`}, {`"parts"`, `"unknown":2,"parts"`}, {`"ordinal"`, `"key":"x","ordinal"`},
		{`"decodedBytes":1`, `"decodedBytes":2`}, {"aaaa", "AAAA"}, {`"formatVersion":4`, `"formatVersion":4.0`},
	} {
		p.root = []byte(strings.Replace(valid, tc.from, tc.to, 1))
		if _, err := OpenManifest(p, "s1", Options{}); Kind(err) != "root_invalid" {
			t.Fatalf("%s: %v", tc.to, err)
		}
	}
	p.root = []byte(valid)
	if _, err := OpenManifest(p, "s1", Options{Expected: &providers.UploadDigest{Size: 1}}); !errors.Is(err, ErrRootMismatch) || p.attempts != 0 {
		t.Fatal(err, p.attempts)
	}
	src, err := OpenManifest(p, "s1", Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	var buf bytes.Buffer
	if _, err = io.Copy(&buf, src); errors.Is(err, ErrInvalid) || Kind(err) != "transport" || p.attempts != 1 || buf.Len() != 0 {
		t.Fatal(err)
	}
}

func TestPrivateSpools(t *testing.T) {
	s := &refusingStore{root: []byte(`{"files":[]}`)}
	first, err := OpenManifest(s, "s1", Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second, err := OpenManifest(s, "s1", Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if first.RootPath == second.RootPath {
		t.Fatal("concurrent readers share a path")
	}
	if data, err := os.ReadFile(first.RootPath); err != nil || !bytes.Equal(data, s.root) {
		t.Fatal(err)
	}
	second.Close()
	if _, err := os.Stat(second.RootPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("spool not removed")
	}
}

func TestDecodeSingle(t *testing.T) {
	type file struct{ Path string }
	var dst struct {
		Files []file
		ID    string
	}
	src, err := OpenManifest(&refusingStore{root: []byte(`{"id":"s1","files":[{"path":"p"}]}`)}, "s1", Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if err := Decode(src, &dst, &dst.Files); err != nil || len(dst.Files) != 1 || dst.Files[0].Path != "p" || dst.ID != "s1" {
		t.Fatal(dst, err)
	}
}

func TestEntryBudget(t *testing.T) {
	for _, entry := range []string{strings.Repeat("[", 33) + "0" + strings.Repeat("]", 33), `{"sourcePath":"` + strings.Repeat("a", 1<<20) + `"}`} {
		if err := countEntries(strings.NewReader(`{"files":[`+entry+`]}`), 1); err == nil {
			t.Fatal("accepted unbounded file entry")
		}
	}
}

func TestPaddedEntry(t *testing.T) {
	r := strings.NewReader(`{"files":[{"key":` + strings.Repeat(" ", 9<<20) + `null}]}`)
	if err := countEntries(r, 1); err == nil {
		t.Fatal("oversized entry accepted")
	}
}

// ListSnapshots has always reported close failures as partial results.
func TestCheckedClose(t *testing.T) {
	s, err := OpenManifest(&refusingStore{root: []byte(`{"files":[]}`)}, "s1", Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	f, err := s.File()
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := s.CloseChecked(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("lost close failure: %v", err)
	}
}

func TestListedRootCannotRedirectSegmentReads(t *testing.T) {
	// ListSnapshots historically accepts nested manifest.json names.
	// A root there cannot direct reads to a different snapshot prefix.
	sum := strings.Repeat("0", 64)
	doc := `{"id":"s1","formatVersion":4,"files":{"encoding":"gzip-snapshot-json-v1","entries":0,"decodedBytes":1,"decodedSha256":"` + sum + `","parts":[{"ordinal":0,"bytes":1,"decodedBytes":1,"sha256":"` + sum + `"}]}}`
	p := &refusingStore{root: []byte(doc)}
	src, err := OpenManifest(p, "s1", Options{Key: "snapshots/s2/s1/manifest.json"})
	if src != nil {
		src.Close()
	}
	if Kind(err) != "root_invalid" || p.attempts != 0 {
		t.Fatalf("key not bound: %v, attempts %d", err, p.attempts)
	}
}

func TestRootEncodingAndNonFinalLength(t *testing.T) {
	// encoding/json replaces invalid UTF-8 with U+FFFD. Match that replacement
	// in the requested id so the id comparison cannot mask a missing UTF-8 check.
	const root = `{"id":"ID","formatVersion":4,"files":{"encoding":"gzip-snapshot-json-v1","entries":0,"decodedBytes":3,"decodedSha256":"HASH","parts":[{"ordinal":0,"bytes":30,"decodedBytes":2,"sha256":"HASH"},{"ordinal":1,"bytes":30,"decodedBytes":1,"sha256":"HASH"}]}}`
	const id = "\uFFFD"
	valid := strings.NewReplacer("HASH", strings.Repeat("a", 64), "ID", id).Replace(root)
	for _, tc := range []struct {
		name, data string
		cut        int64
		want       string
	}{
		{"valid", valid, 2, ""},
		{"invalid_utf8", strings.Replace(valid, id, "\xff", 1), 2, "root_invalid"},
		{"short_non_final", valid, 3, "root_invalid"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc, err := parseRoot([]byte(tc.data), id, Limits{PartDecodedBytes: tc.cut})
			if Kind(err) != tc.want || (doc != nil) != (tc.want == "") {
				t.Fatalf("want %q, got document %v, error %v", tc.want, doc, err)
			}
		})
	}
}

type failedDisk struct{ err error }

func (d failedDisk) Read([]byte) (int, error) { return 0, d.err }

func TestManifestReadFailure(t *testing.T) {
	disk := failedDisk{&os.PathError{Op: "read", Path: "logical", Err: errors.New("disk error")}}
	if err := countEntries(disk, 0); !errors.Is(err, disk.err) {
		t.Errorf("count lost disk error: %v", err)
	}
	if err := decompress(disk, io.Discard, 1); !errors.Is(err, disk.err) {
		t.Errorf("gzip lost disk error: %v", err)
	}
}

// Redirect both manifest state defaults for direct and indirect readers.
func TestMain(m *testing.M) {
	home, err := os.MkdirTemp("", "manifestsource-*")
	if err != nil {
		panic(err)
	}
	for _, key := range []string{"HOME", "USERPROFILE"} {
		if err := os.Setenv(key, home); err != nil {
			panic(err)
		}
	}
	providers.ManifestDataDir = func() string { return filepath.Join(home, "data") }
	code := m.Run()
	_ = os.RemoveAll(home)
	os.Exit(code)
}

func TestManifestState(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil || providers.ManifestDataDir() != filepath.Join(home, "data") {
		t.Fatal("manifest reads must use a temporary HOME and data dir")
	}
}

func TestManifestSpoolPrivacy(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix permissions and HOME fallback")
	}
	if providers.ManifestDataDir() != filepath.Join(os.Getenv("HOME"), "data") {
		t.Fatal("refusing to modify a non-test data dir")
	}
	t.Setenv("HOME", "")
	if err := os.Unsetenv("HOME"); err != nil {
		t.Fatal(err)
	}
	data := providers.ManifestDataDir()
	if err := os.MkdirAll(data, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(data, 0755); err != nil {
		t.Fatal(err)
	}
	t.Run("single", func(t *testing.T) {
		const logical = "{\"files\":[]}\n"
		src, err := OpenManifest(&refusingStore{root: []byte(logical)}, "s1", Options{})
		if err != nil {
			t.Fatal(err)
		}
		defer src.Close()
		b, err := io.ReadAll(src)
		want := providers.UploadDigest{Size: int64(len(logical)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(logical)))}
		got, digestErr := src.RootDigest()
		if digestErr != nil {
			t.Fatal(digestErr)
		}
		if err != nil || string(b) != logical || got != want || filepath.Dir(src.RootPath) != filepath.Clean(os.TempDir()) {
			t.Fatalf("single: %q %+v in %s: %v", b, src.Root, src.RootPath, err)
		}
	})

	f, err := os.Open("../testdata/manifest-v4-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	var v struct {
		RootBase64 []byte
		Parts      []struct{ StoredBase64 []byte }
	}
	dec := json.NewDecoder(f)
	if _, err := dec.Token(); err != nil {
		t.Fatal(err)
	}
	if err := dec.Decode(&v); err != nil || len(v.Parts) != 1 {
		t.Fatalf("expected one-part vector: %v", err)
	}
	for _, tc := range []string{"data", "staging", "helper", "group", "other", "symlink"} {
		t.Run(tc, func(t *testing.T) {
			dir, opts := data, Options{}
			if tc != "data" {
				dir = t.TempDir()
				if tc == "helper" {
					old := providers.ManifestStagingDir
					providers.ManifestStagingDir = func() string { return dir }
					t.Cleanup(func() { providers.ManifestStagingDir = old })
				} else {
					opts.StagingDir = dir
				}
				if err := os.Chmod(dir, 0755); err != nil {
					t.Fatal(err)
				}
			}
			leaf := filepath.Join(dir, "manifest-reads")
			switch tc {
			case "group", "other":
				if err := os.Mkdir(leaf, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(leaf, map[string]os.FileMode{"group": 0750, "other": 0705}[tc]); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				if err := os.Symlink(t.TempDir(), leaf); err != nil {
					t.Fatal(err)
				}
			}
			opts.FetchPart = func(_, dst string, _ int64) error { return os.WriteFile(dst, v.Parts[0].StoredBase64, 0600) }
			src, err := OpenManifest(&refusingStore{root: v.RootBase64}, "s1", opts)
			if err != nil {
				t.Fatal(err)
			}
			defer src.Close()
			logical, err := src.File()
			if tc == "group" || tc == "other" || tc == "symlink" {
				if err == nil || Kind(err) != "transport" {
					t.Fatalf("unsafe leaf: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if filepath.Dir(filepath.Dir(logical.Name())) != leaf {
				t.Fatalf("spooled at %s, want under %s", logical.Name(), leaf)
			}
			for path, want := range map[string]os.FileMode{dir: 0755, leaf: 0700} {
				if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != want {
					t.Fatalf("expected %04o on %s: %v", want, path, err)
				}
			}
		})
	}
}

type countingRoot struct {
	Reader *bytes.Reader
	read   int
}

func (c *countingRoot) ReadAt(p []byte, off int64) (int, error) {
	n, err := c.Reader.ReadAt(p, off)
	c.read += n
	return n, err
}

func TestSingleRootReads(t *testing.T) {
	data := []byte(`{"files":[]}`)
	for _, attested := range []bool{false, true} {
		r := &countingRoot{Reader: bytes.NewReader(data)}
		want := providers.UploadDigest{Size: int64(len(data)), SHA256: fmt.Sprintf("%x", sha256.Sum256(data))}
		s := ManifestSource{Root: providers.UploadDigest{Size: want.Size}}
		if attested {
			s.opts.Expected = &want
		}
		if err := s.inspectRoot(r, "s1"); err != nil {
			t.Fatal(err)
		}
		if r.read != len(data) || (s.Root.SHA256 != "") != attested {
			t.Errorf("attested=%v read=%d want=%d digest=%q", attested, r.read, len(data), s.Root.SHA256)
		}
	}
}

func TestLazyRootDigest(t *testing.T) {
	data := []byte(`{"files":[]}`)
	src, err := OpenManifest(&refusingStore{root: data}, "s1", Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if src.Root.SHA256 != "" {
		t.Fatal("unexpected eager hash")
	}
	if _, err := io.ReadFull(src, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	got, err := src.RootDigest()
	if err != nil || got.SHA256 != fmt.Sprintf("%x", sha256.Sum256(data)) {
		t.Fatal(got, err)
	}
	rest, err := io.ReadAll(src)
	if err != nil || !bytes.Equal(rest, data[1:]) {
		t.Fatal("digest moved the reader", err)
	}
	src.Close()
	if cached, err := src.RootDigest(); err != nil || cached != got {
		t.Fatal("digest was not cached", cached, err)
	}
}
