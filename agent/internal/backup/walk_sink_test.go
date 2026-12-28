package backup

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

func TestSpilledWalkOracle(t *testing.T) {
	for _, c := range backupCorpus(t, 42) {
		checkSpilledOracle(t, c)
	}
}

func checkSpilledOracle(t *testing.T, c corpusCase) {
	m := &BackupManager{config: BackupConfig{CaptureSecurityDescriptors: c.security}}
	want, ws, we := m.referenceCollect(t.Context(), c.roots, c.exclude, c.journals)
	sink := newWalkSink(testSpool(t), 1000)
	sink.options.limit = 1
	gs, ge := m.walkBackupFiles(t.Context(), c.roots, c.exclude, c.journals, sink)
	var got []backupFile
	if err := sink.drain(func(f backupFile) error { got = append(got, f); return nil }); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(gs, ws) || fmt.Sprint(ge) != fmt.Sprint(we) {
		t.Fatalf("%s files %d/%d, skips %+v/%+v, errors %v/%v", c.name, len(got), len(want), gs, ws, ge, we)
	}
}

func TestWalkDuplicate(t *testing.T) {
	for _, sink := range []*walkSink{{}, newWalkSink(testSpool(t), 1)} {
		for _, name := range []string{"a", "b", "a", "A", "\xff", "a"} {
			if err := sink.add(backupFile{snapshotPath: name, sourcePath: fmt.Sprint(sink.seq), modTime: time.Unix(0, 1)}); err != nil {
				t.Fatal(err)
			}
		}
		var order string
		if err := sink.drain(func(f backupFile) error { order += f.sourcePath; return nil }); err != nil || order != "3014" {
			t.Fatal(order, err)
		}
	}
}

type unreadableEntry struct{ fs.DirEntry }

func (unreadableEntry) Info() (fs.FileInfo, error) { return nil, fs.ErrPermission }

func TestUnreadableWalk(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "a"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "b"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	sink := &walkSink{}
	sink.options.read = func(f *os.File, n int) ([]fs.DirEntry, error) {
		if f.Name() != root {
			return nil, fs.ErrPermission
		}
		entries, err := f.ReadDir(n)
		for i, e := range entries {
			if !e.IsDir() {
				entries[i] = unreadableEntry{e}
			}
		}
		return entries, err
	}
	_, err := new(BackupManager).walkBackupFiles(t.Context(), []string{root}, nil, nil, sink)
	if err == nil || !strings.HasPrefix(err.Error(), "walk error for "+filepath.Join(root, "a")) || !strings.Contains(err.Error(), "\nfailed to read info for "+filepath.Join(root, "b")) {
		t.Fatal(err)
	}
}

func TestWalkSpoolPreflight(t *testing.T) {
	parent := filepath.Join(t.TempDir(), "state")
	if _, err := TrustedStateDir(parent); err != nil {
		t.Fatal(err)
	}
	staging := filepath.Join(parent, "journal")
	if _, err := openWalkSpool(staging, ^uint64(0)); err == nil || !strings.HasPrefix(err.Error(), "disk_full: ") || !strings.Contains(err.Error(), parent) || !strings.Contains(err.Error(), "next run resumes") {
		t.Fatal(err)
	}
	d, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestWalkFirstWinsAfterCompaction(t *testing.T) {
	sink := newWalkSink(testSpool(t), 1)
	for i := range extsort.MaxRuns + 1 {
		if err := sink.add(backupFile{snapshotPath: "same", sourcePath: fmt.Sprint(i), modTime: time.Unix(0, 1)}); err != nil {
			t.Fatal(err)
		}
	}
	var got []string
	if err := sink.drain(func(f backupFile) error { got = append(got, f.sourcePath); return nil }); err != nil || len(got) != 1 || got[0] != "0" {
		t.Fatalf("got %v, want only source 0, err %v", got, err)
	}
}
