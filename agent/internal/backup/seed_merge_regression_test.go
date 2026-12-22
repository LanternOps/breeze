package backup

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCheckpointVolumeRoot(t *testing.T) {
	root := string(filepath.Separator)
	if filepath.Separator == '\\' {
		root = `C:\`
	}
	c := newSeedCheckpoint(testSpool(t), 128, []string{root}, []string{"*.tmp"})
	defer func() {
		if err := c.entries.Close(); err != nil {
			t.Error(err)
		}
	}()
	done := make(chan bool, 1)
	go func() { done <- c.excluded(root, "path_0") }()
	select {
	case excluded := <-done:
		if excluded {
			t.Fatal("excluded volume root")
		}
	case <-time.After(time.Second):
		t.Fatal("parent walk stuck at volume root")
	}
}

func TestCheckpointSurvivingSources(t *testing.T) {
	d := testSpool(t)
	b := baseSpoolOptions{dir: d, checkpoint: true}.builder()
	c := newSeedCheckpoint(d, 1024, []string{"root", "root/cache"}, []string{"cache"})
	defer func() {
		if err := c.entries.Close(); err != nil {
			t.Error(err)
		}
	}()
	want := map[string]bool{}
	failed := map[string]bool{}
	fresh := map[string]string{}
	protected := map[string]bool{}
	add := func(f SnapshotFile, fail bool) {
		if err := c.add(f, fail); err != nil {
			t.Fatal(err)
		}
		if !fail {
			want[f.SourcePath] = true
		}
	}
	placeholder := SnapshotFile{SourcePath: "root/cache", SeedRoot: "path_0", Kind: KindDir, Placeholder: true}
	b.keep(&placeholder)
	add(placeholder, false)
	// Enumerate pairs of duplicate base memberships and slice outcomes.
	for i, a := range []string{"", "path_0", "path_1"} {
		for j, z := range []string{"", "path_0", "path_1"} {
			for _, kind := range []string{"none", "placeholder", "volatile", "failed", "stable", "tainted"} {
				key := fmt.Sprintf("root/cache/%d%d-%s", i, j, kind)
				for n, label := range []string{a, z} {
					if label == "" {
						continue
					}
					old := SnapshotFile{SourcePath: key, SeedRoot: label, BackupPath: fmt.Sprintf("old/%s/%d", key, n)}
					b.keep(&old)
					if label == "path_1" {
						want[key] = true
					}
				}
				f := SnapshotFile{SourcePath: key, SeedRoot: "path_1", BackupPath: "new/" + key}
				switch kind {
				case "none":
					continue
				case "failed":
					if !want[key] {
						failed[key] = true
					}
				case "placeholder":
					f.Kind = KindDir
					f.Placeholder = true
					f.BackupPath = ""
				case "volatile":
					f.Volatile = true
				case "tainted":
					old := SnapshotFile{SourcePath: key, SeedRoot: "path_1", BackupPath: "A/" + key}
					b.keep(&old)
					old.BackupPath = "a/" + key
					b.keep(&old)
					f.Volatile = true
					if !want[key] {
						fresh[key] = f.BackupPath
					} else {
						protected[key] = true
					}
				}
				add(f, kind == "failed")
			}
		}
	}
	base, _, err := b.finish(&Snapshot{ID: "prior"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := base.Close(); err != nil {
			t.Error(err)
		}
	}()
	var buf bytes.Buffer
	s := &Snapshot{}
	sink, err := newManifestSink(&buf, s)
	if err != nil {
		t.Fatal(err)
	}
	if err = c.merge(t.Context(), base, s, newSDTable(), sink, &streamResult{}); err != nil {
		t.Fatal(err)
	}
	if err = sink.Finish(s); err != nil {
		t.Fatal(err)
	}
	var wire Snapshot
	if err = json.Unmarshal(buf.Bytes(), &wire); err != nil {
		t.Fatal(err)
	}
	for _, f := range wire.Files {
		delete(want, f.SourcePath)
		if protected[f.SourcePath] && f.Volatile {
			t.Errorf("volatile replaced a surviving clean duplicate: %s", f.SourcePath)
		}
		if obj, ok := fresh[f.SourcePath]; ok && obj != f.BackupPath {
			t.Errorf("tainted copy beat %s", obj)
		}
	}
	for _, key := range wire.IncompleteFilePaths {
		delete(failed, key)
	}
	if len(want)+len(failed) > 0 {
		t.Errorf("lost keys %v, missing incomplete paths %v", want, failed)
	}
	o := c.outcomes
	if uint64(o.Carried+o.Replaced+o.DroppedByFilter+o.DroppedDeleted) != base.count {
		t.Fatal(o, base.count)
	}
}

func TestCheckpointShortBase(t *testing.T) {
	d := testSpool(t)
	b := baseSpoolOptions{dir: d, checkpoint: true}.builder()
	b.keep(&SnapshotFile{SourcePath: "root/x", BackupPath: "x"})
	base, _, err := b.finish(&Snapshot{ID: "prior"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := base.Close(); err != nil {
			t.Error(err)
		}
	}()
	base.count++
	c := newSeedCheckpoint(d, 128, nil, nil)
	defer func() {
		if err := c.entries.Close(); err != nil {
			t.Error(err)
		}
	}()
	s := &Snapshot{}
	sink, err := newManifestSink(&bytes.Buffer{}, s)
	if err != nil {
		t.Fatal(err)
	}
	if err = c.merge(t.Context(), base, s, newSDTable(), sink, &streamResult{}); err == nil || !strings.Contains(err.Error(), "count mismatch") {
		t.Fatalf("short base accepted: %v", err)
	}
}

func TestCheckpointPendingBound(t *testing.T) {
	c := newSeedCheckpoint(testSpool(t), 128, []string{"path_0"}, nil)
	defer func() {
		if err := c.entries.Close(); err != nil {
			t.Error(err)
		}
	}()
	for i := range coverageSampleLimit {
		dir := fmt.Sprintf("path_0/%d", i)
		c.pending(backupFile{snapshotPath: dir + "/a"})
		c.pending(backupFile{snapshotPath: dir + "/b"})
		if len(c.coverage.PendingRoots) != i+1 || filepath.ToSlash(c.coverage.PendingRoots[i]) != dir || c.coverage.PendingRootsTruncated {
			t.Fatal(i)
		}
	}
	c.pending(backupFile{snapshotPath: "path_0/extra/a"})
	if !c.coverage.PendingRootsTruncated || len(c.coverage.PendingRoots) != coverageSampleLimit {
		t.Fatal("unbounded pending sample")
	}
}
