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
	files := []backupFile{{sourcePath: "a\xff", snapshotPath: "b", originalPath: "o", linkTarget: "x", walkSlot: sdOverflow, modTime: time.Unix(0, 1), winAttrs: 32, placeholder: true}, {walkSlot: maxSDSlots, owner: &FileOwner{UID: 1, GID: 2}, modTime: time.Unix(-1, 5)}}
	files = append(files, backupFile{walkSlot: int(^uint(0) >> 1), modTime: time.Unix(0, 1)})
	files = append(files, backupFile{owner: &FileOwner{UID: 1, GID: 2}, pathUsers: &PathUsers{UIDs: []int{3, 1 << 31}}, modTime: time.Unix(0, 1)},
		backupFile{pathUsers: &PathUsers{UIDs: []int{}}, modTime: time.Unix(0, 1)}, backupFile{pathUsers: &PathUsers{Unknown: true}, walkSlot: 3, modTime: time.Unix(0, 1)})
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

func TestWalkSpoolDescriptorSize(t *testing.T) {
	dir := testSpool(t)
	walk := newWalkSink(dir, 1)
	f := backupFile{snapshotPath: "item", kind: KindDir, modTime: time.Unix(0, 1)}
	plain, err := encodeWalkRecord(f, 0)
	if err != nil {
		t.Fatal(err)
	}
	f.sd = bytes.Repeat([]byte{42}, 512)
	if err := walk.add(f); err != nil {
		t.Fatal(err)
	}
	if err := walk.sorted.Drain(func(raw []byte) error {
		// The old fixture had a 68-byte header including a uint32 descriptor length.
		t.Logf("walk bytes per entry: old %d, now %d", 68+len(f.sd), len(raw))
		if len(raw) != len(plain) {
			t.Errorf("descriptor added %d bytes", len(raw)-len(plain))
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	s, err := (streamPass{dir: dir, budget: 1, provider: newMockProvider()}).join(t.Context(), walk, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	if err := s.sorted.Drain(func(raw []byte) error {
		if bytes.Contains(raw, f.sd) {
			t.Error("decision retained descriptor bytes")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
