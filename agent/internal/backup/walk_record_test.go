package backup

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestWalkRecord(t *testing.T) {
	files := []backupFile{{sourcePath: "a\xff", snapshotPath: "b", originalPath: "o", linkTarget: "x", sd: []byte{}, modTime: time.Unix(0, 1), winAttrs: 32, placeholder: true}, {sd: []byte{1, 2, 3}, owner: &FileOwner{UID: 1, GID: 2}, modTime: time.Unix(-1, 5)}}
	for _, c := range backupCorpus(t, 1) {
		fs, _, _ := new(BackupManager).referenceCollect(t.Context(), c.roots, c.exclude, c.journals)
		files = append(files, fs...)
	}
	for i, f := range files {
		b, err := encodeWalkRecord(f, uint64(i))
		if err != nil {
			t.Fatal(err)
		}
		got, n, err := decodeWalkRecord(b)
		if err != nil || n != uint64(i) || !reflect.DeepEqual(got, f) {
			t.Fatalf("%+v vs %+v: %v", got, f, err)
		}
		a, err := json.Marshal(contentlessEntry(f))
		if err != nil {
			t.Fatal(err)
		}
		z, err := json.Marshal(contentlessEntry(got))
		if err != nil || !bytes.Equal(a, z) {
			t.Fatal(string(a), string(z), err)
		}
		if _, _, err := decodeWalkRecord(b[:len(b)-1]); err == nil {
			t.Fatal("truncated")
		}
	}
	if _, err := encodeWalkRecord(backupFile{sourcePath: strings.Repeat("a", 1<<20+1)}, 0); err == nil {
		t.Fatal("oversize")
	}
}
