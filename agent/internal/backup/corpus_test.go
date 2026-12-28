package backup

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type corpusCase struct {
	name            string
	roots, journals []string
	exclude         *excludeMatcher
	security        bool
	base            []SnapshotFile
}

func backupCorpus(t *testing.T, seed int64) []corpusCase {
	t.Helper()
	root := t.TempDir()
	path := func(n string) string { return filepath.Join(root, n) }
	for _, d := range []string{"empty", "nested", "excluded", "journal", "onlytmp"} {
		if err := os.Mkdir(path(d), 0700); err != nil {
			t.Fatal(err)
		}
	}
	// Override the umask so only child counts decide these entries on Unix.
	for _, d := range []string{"plain", "plain/empty", "plain/full", "plain/filtered", "plain/nested", "plain/nested/empty"} {
		if err := os.Mkdir(path(d), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path(d), 0755); err != nil {
			t.Fatal(err)
		}
	}
	names := []string{"plain/full/file", "plain/filtered/file.tmp", "A.txt", "a.txt", "é", "e\u0301", "nested/one", "nested/two", "onlytmp/f.tmp", "excluded/data", "journal/data", strings.Repeat("x", 254)}
	if runtime.GOOS != "windows" && runtime.GOOS != "darwin" {
		names = append(names, "bad\xff")
	}
	rng := rand.New(rand.NewSource(seed))
	for range 20 {
		names = append(names, fmt.Sprintf("nested/%x", rng.Uint64()))
	}
	for _, n := range names {
		if err := os.WriteFile(path(n), []byte("data"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("nested/one", path("link")); err != nil && runtime.GOOS != "windows" {
		t.Fatal(err)
	}
	base := []SnapshotFile{}
	for i, n := range []string{"one", "two", "one"} {
		src := path("nested/" + n)
		fi, err := os.Stat(src)
		if err != nil {
			t.Fatal(err)
		}
		mt := fi.ModTime()
		if i == 1 {
			mt = mt.Add(-time.Hour)
		}
		base = append(base, SnapshotFile{SourcePath: src, Size: fi.Size(), ModTime: mt, Checksum: fmt.Sprintf("%x", sha256.Sum256([]byte("data"))), BackupPath: []string{"files/A", "files/a", "files/last"}[i]})
	}
	return []corpusCase{
		{name: "empty", roots: []string{path("empty")}},
		{name: "single", roots: []string{path("nested/one")}},
		{name: "overlap and duplicate paths", roots: []string{root, path("nested"), root}, base: base},
		{name: "exclusions", roots: []string{root}, exclude: newExcludeMatcher([]string{"excluded", "journal", "*.tmp"}), journals: []string{path("journal")}},
		{name: "ordered errors", roots: []string{"", path("missing"), root, path("missing2"), "", "", ""}},
	}
}

func corpusJournals(t *testing.T, seed int64) map[string][]byte {
	h := journalHeader{SnapshotID: fmt.Sprint(seed), Identity: "corpus", CreatedAt: time.Now(), FormatVersion: journalFormatVersion}
	var b bytes.Buffer
	write := func(v any) {
		if err := json.NewEncoder(&b).Encode(v); err != nil {
			t.Fatal(err)
		}
	}
	write(h)
	e := journalEntryLine{SnapshotFile: SnapshotFile{SourcePath: "shadow", OriginalPath: "z", Size: 4}, Verification: &journalVerification{StoredObjectCheck: storedCheckOK}}
	write(e)
	e.SourcePath = "a"
	e.OriginalPath = ""
	write(e)
	out := map[string][]byte{"verified": bytes.Clone(b.Bytes()), "torn": append(bytes.Clone(b.Bytes()), '{')}
	write(journalHeaderUpdate{HeaderUpdate: h})
	out["rollback"] = bytes.Clone(b.Bytes())
	write(e)
	out["after rollback"] = bytes.Clone(b.Bytes())
	e.Size++
	e.Verification = nil
	write(e)
	out["replaced"] = b.Bytes()
	return out
}
