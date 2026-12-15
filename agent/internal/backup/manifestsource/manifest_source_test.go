package manifestsource

import (
	"bytes"
	"errors"
	"io"
	"os"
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
	if _, err = io.Copy(&buf, src); !errors.Is(err, ErrInvalid) || Kind(err) != "transport" || p.attempts != 1 || buf.Len() != 0 {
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
