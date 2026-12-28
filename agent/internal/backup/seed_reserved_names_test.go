package backup

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"
	"github.com/breeze-rmm/agent/internal/backup/vss"
)

// Names that a shell on Windows can leave behind, but that most programs
// there cannot open.
var reservedNames = map[string]string{
	"Exports/nul":        "output of a command",
	"Exports/aux.txt":    "reserved with an extension",
	"repo/aux/notes":     "in a folder with a reserved name",
	"names/dot.":         "ends in a dot",
	"names/space ":       "ends in a space",
	"names/folder./file": "in a folder that ends in a dot",
}

// An ordinary path on Windows leads to these when a name above is meant.
var twinNames = map[string]string{
	"names/dot":         "no dot",
	"names/space":       "no space",
	"names/folder/file": "in a folder without a dot",
}

// readSource reads a source as the real writers do.
func readSource(name string) ([]byte, error) {
	f, err := literalpath.Open(name)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return io.ReadAll(f)
}

func reservedPath(root, name string) string { return filepath.Join(root, filepath.FromSlash(name)) }

// createReservedNames creates the files under their literal names.
func createReservedNames(t *testing.T, root string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		root = `\\?\` + root
		// Before the cleanup of the test folder.
		t.Cleanup(func() {
			if err := os.RemoveAll(root); err != nil {
				t.Error(err)
			}
		})
	}
	at := time.Now().Add(-verifiedTestAge).Truncate(time.Second)
	for i, names := range []map[string]string{reservedNames, twinNames} {
		for name, content := range names {
			p := reservedPath(root, name)
			at := at.Add(-time.Duration(i) * time.Hour)
			// A mode that gives the folder an entry of its own on any system.
			mustKind(t, os.MkdirAll(filepath.Dir(p), 0755), os.WriteFile(p, []byte(content), 0644), os.Chtimes(p, at, at),
				os.Chmod(filepath.Dir(p), 0700), os.Chtimes(filepath.Dir(p), at, at))
		}
	}
}

// useShadowCopy lets the runs read through a path where Windows takes every
// name literally, as in a shadow copy.
func useShadowCopy(s *seriesServer) {
	if runtime.GOOS == "windows" {
		drive := filepath.VolumeName(s.root)
		s.vss = &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{drive: `\\?\` + drive}}}
	}
}

// checkReservedNames wants every file with its own content, size and time,
// recorded under its ordinary path, and the time of the folder too.
func checkReservedNames(t *testing.T, store *mockProvider, root string, m *Snapshot) {
	t.Helper()
	for _, names := range []map[string]string{reservedNames, twinNames} {
		for name, content := range names {
			checkReservedName(t, store, reservedPath(root, name), content, m)
		}
	}
	for _, name := range []string{"names/folder.", "names/folder"} {
		p := reservedPath(root, name)
		info, err := literalpath.Lstat(p)
		mustKind(t, err)
		i := slices.IndexFunc(m.Files, func(f SnapshotFile) bool { return f.Kind == KindDir && journalEntryKey(f) == p })
		// Windows records a plain folder only with its permissions.
		if i < 0 && runtime.GOOS != "windows" || i >= 0 && !m.Files[i].ModTime.Equal(info.ModTime()) {
			t.Errorf("no entry with the time of the folder %q", p)
		}
	}
}

func checkReservedName(t *testing.T, store *mockProvider, p, content string, m *Snapshot) {
	t.Helper()
	info, err := literalpath.Lstat(p)
	mustKind(t, err)
	i := slices.IndexFunc(m.Files, func(f SnapshotFile) bool { return journalEntryKey(f) == p })
	if i < 0 {
		t.Errorf("%q is missing in %q", p, autoNames(m))
	} else if f := m.Files[i]; string(store.files[f.BackupPath]) != content || f.Size != int64(len(content)) || !f.ModTime.Equal(info.ModTime()) || f.Volatile {
		t.Errorf("%q has content %q, entry %+v", p, store.files[f.BackupPath], f)
	}
}

// Files whose names Windows reserves are part of a backup in parts, exactly as
// of an ordinary backup, and never stop the series.
func TestSeedReservedNames(t *testing.T) {
	t.Run("live", func(t *testing.T) { testSeedReservedNames(t, func(*seriesServer) {}) })
	t.Run("shadow copy", func(t *testing.T) { testSeedReservedNames(t, useShadowCopy) })
}

func testSeedReservedNames(t *testing.T, source func(*seriesServer)) {
	eachSeries(t, func(t *testing.T, auto bool) {
		s := newSeriesServer(t, 24)
		createReservedNames(t, s.root)
		selected := t.TempDir()
		createReservedNames(t, selected)
		s.extraRoots = []string{reservedPath(selected, "Exports/nul"), reservedPath(selected, "names/dot."), reservedPath(selected, "names/folder.")}
		source(s)
		check := func(m *Snapshot) {
			t.Helper()
			checkReservedNames(t, s.store, s.root, m)
			for _, name := range []string{"Exports/nul", "names/dot.", "names/folder./file"} {
				checkReservedName(t, s.store, reservedPath(selected, name), reservedNames[name], m)
			}
		}
		s.autoEnabled = auto
		if !auto {
			if first := s.slice(t, 3, "", "objects"); len(first.Coverage.UnknownSubtrees) != 0 || first.Size == 0 {
				t.Fatalf("first part of %d bytes, unknown %q", first.Size, first.Coverage.UnknownSubtrees)
			}
			check(s.slice(t, 100, "", "inventory_exhausted"))
			s.next.SliceKind = "reconcile"
		} else {
			s.startKind(t, true)
		}
		_, part := s.pendingPart(t, "compare")
		check(part)
		s.settleKind(t, "")

		var closed Snapshot
		mustKind(t, json.Unmarshal(s.store.files[s.att.ManifestKey], &closed))
		check(&closed)
		r, err := RestoreFromSnapshot(s.store, RestoreConfig{SnapshotID: closed.ID, TargetPath: t.TempDir(), WorkRoot: t.TempDir()}, nil)
		mustKind(t, err)
		// A restore on Windows refuses such a name and says so.
		refused := 0
		if runtime.GOOS == "windows" {
			refused = len(reservedNames)
			for name := range reservedNames {
				if !slices.Contains(r.FailedFiles, reservedPath(s.root, name)) || !strings.Contains(strings.Join(r.Warnings, "\n"), "invalid_windows_name") {
					t.Errorf("%q not reported in %q %q", name, r.FailedFiles, r.Warnings)
				}
			}
		}
		// Folders can have entries of their own, also those with such names.
		if r.FilesFailed < refused || refused == 0 && r.FilesFailed != 0 || r.FilesRestored+r.FilesFailed != len(closed.Files) {
			t.Errorf("restored %d, failed %d of %d: %q", r.FilesRestored, r.FilesFailed, len(closed.Files), r.Warnings)
		}
	})
}

// An older agent finished its list without these files, recorded them as
// skipped, and then failed on its own record, again in every later run. The
// list is used as it is. The comparison at the end takes the files.
func TestSeedReservedNamesSkippedEarlier(t *testing.T) {
	s := newSeriesServer(t, 24)
	if j, err := s.run(t, 1, ""); err != nil || j.Snapshot == nil {
		t.Fatal(j, err)
	}
	createReservedNames(t, s.root)
	useShadowCopy(s)
	skipped := []byte(`{"Path":"path_0/Exports/nul","Reason":"name: unsafe child component"}
{"Path":"path_0/repo/aux/deep/nul","Reason":"name: unsafe child component"}
{"Path":"path_0/..","Reason":"name: unsafe child component"}
`)
	sum := sha256.Sum256(skipped)
	files := 0
	mustKind(t, filepath.WalkDir(s.stage, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.Name() != "cursor" {
			return err
		}
		files++
		data, err := os.ReadFile(p)
		mustKind(t, err)
		var cursor map[string]json.RawMessage
		mustKind(t, json.Unmarshal(data[sha256.Size:], &cursor))
		if string(cursor["seedInventoryComplete"]) != "true" {
			t.Fatalf("list not complete: %s", data[sha256.Size:])
		}
		for name, value := range map[string]any{"Skipped": 3, "SkipEnd": len(skipped), "SkipHash": sum[:]} {
			raw, err := json.Marshal(value)
			mustKind(t, err)
			cursor[name] = raw
		}
		body, err := json.Marshal(cursor)
		mustKind(t, err)
		check := sha256.Sum256(body)
		mustKind(t, os.WriteFile(filepath.Join(filepath.Dir(p), "skipped"), skipped, 0600),
			os.WriteFile(p, bytes.Join([][]byte{check[:], body}, nil), 0600))
		return nil
	}))
	if files != 1 {
		t.Fatalf("%d lists", files)
	}
	want := []string{reservedPath(s.root, "Exports/nul"), reservedPath(s.root, "repo/aux/deep/nul"), s.root}
	for _, limit := range []int32{3, 100} {
		j, err := s.run(t, limit, "")
		if err != nil {
			t.Fatal(err)
		}
		part := s.promote(t, j)
		if part == nil || j.SeedResult.UnknownSubtrees != 3 || !slices.Equal(part.Coverage.UnknownSubtrees, want) {
			t.Fatalf("part %+v", j.SeedResult)
		}
	}
	s.next.SliceKind = "reconcile"
	s.settleKind(t, "")
	var closed Snapshot
	mustKind(t, json.Unmarshal(s.store.files[s.att.ManifestKey], &closed))
	checkReservedNames(t, s.store, s.root, &closed)
}

// An ordinary backup of the live files, also when one of them is selected.
func TestReservedNamesOrdinary(t *testing.T) {
	root := t.TempDir()
	createReservedNames(t, root)
	link := filepath.Join(root, "Exports", "prn")
	linkErr := os.Symlink("target", literalpath.For(link))
	store := newMockProvider()
	run := func(paths ...string) *Snapshot {
		t.Helper()
		m := NewBackupManager(BackupConfig{Provider: store, Paths: paths, StagingDir: privateStreamStage(t, t.TempDir()), CaptureSecurityDescriptors: true})
		j, err := m.RunBackup()
		if err != nil || j.ErrorCount != 0 || j.Snapshot == nil {
			t.Fatalf("%v %+v", err, j)
		}
		if strings.Contains(j.Warning, `\\?\`) || j.Warning != "" && runtime.GOOS != "windows" {
			t.Errorf("warning %q", j.Warning)
		}
		return j.Snapshot
	}
	first := run(root)
	checkReservedNames(t, store, root, first)
	sent := map[string]int{}
	for _, call := range store.uploadCalls {
		if sent[call.remotePath]++; sent[call.remotePath] > 1 {
			t.Errorf("%s sent again: the source seemed to change", call.remotePath)
		}
	}
	if linkErr == nil && !slices.ContainsFunc(first.Files, func(f SnapshotFile) bool { return f.SourcePath == link && f.LinkTarget == "target" }) {
		t.Errorf("no link in %+v", first.Files)
	}
	checkReservedNames(t, store, root, run(root)) // unchanged
	got := map[string]string{}
	selected := run(reservedPath(root, "Exports/nul"), reservedPath(root, "names/dot."), reservedPath(root, "names/folder."))
	for _, f := range selected.Files {
		if f.HasContent() {
			got[f.SourcePath] = string(store.files[f.BackupPath])
		}
	}
	want := map[string]string{}
	for _, name := range []string{"Exports/nul", "names/dot.", "names/folder./file"} {
		checkReservedName(t, store, reservedPath(root, name), reservedNames[name], selected)
		want[reservedPath(root, name)] = reservedNames[name]
	}
	if !maps.Equal(got, want) {
		t.Errorf("selected %q, want %q", got, want)
	}
}

// Each way in which a run looks at a source, or looks at it again.
func TestReservedNamesReaders(t *testing.T) {
	root := t.TempDir()
	createReservedNames(t, root)
	r := &streamRun{seed: &seedCheckpoint{}}
	looks := pathLooks{ctx: t.Context(), seen: map[string]os.FileInfo{}}
	for _, names := range []map[string]string{reservedNames, twinNames} {
		for name, content := range names {
			p := reservedPath(root, name)
			info, err := literalpath.Lstat(p)
			mustKind(t, err)
			sum, err := sha256File(p)
			mustKind(t, err)
			if sum != digestBytes([]byte(content)).SHA256 {
				t.Errorf("%q: other content", name)
			}
			staged, digest, err := stageCopy(t.Context(), t.TempDir(), p)
			mustKind(t, err)
			if data, err := os.ReadFile(staged); err != nil || string(data) != content || digest.SHA256 != sum {
				t.Errorf("%q staged as %q %v", name, data, err)
			}
			before, err := statBeforeUpload(p)
			mustKind(t, err)
			base, err := StatBaseline(p)
			mustKind(t, err, checkSourceUnchanged(p, "after", base), openDataReparseFile(p))
			if before.size != int64(len(content)) || base.Size != before.size || !before.modTime.Equal(info.ModTime()) || !base.ModTime.Equal(info.ModTime()) {
				t.Errorf("%q: %+v %+v", name, before, base)
			}
			packed, unpacked := filepath.Join(t.TempDir(), "gz"), filepath.Join(t.TempDir(), "file")
			mustKind(t, CompressFile(p, packed), DecompressFile(packed, unpacked))
			if data, err := os.ReadFile(unpacked); err != nil || string(data) != content {
				t.Errorf("%q compressed as %q %v", name, data, err)
			}
			if leaf := leafAbove(p); leaf != p {
				t.Errorf("%q found as %q", p, leaf)
			}
			if below := filepath.Join(p, "gone", "file"); leafAbove(below) != p {
				t.Errorf("%q is not in place of a folder", p)
			}
			if !r.takes(p, []string{filepath.Dir(p)}) {
				t.Errorf("%q not taken", p)
			}
			if !os.SameFile(looks.at(p), info) {
				t.Errorf("%q is another file", p)
			}
			sd, err := fileSecurity(p)
			mustKind(t, err)
			literal, err := fileSecurity(literalpath.For(p))
			if err != nil || !bytes.Equal(sd, literal) {
				t.Errorf("%q: other permissions, %v", name, err)
			}
		}
	}
	a := &autoSelection{}
	if a.sameRoot(reservedPath(root, "names/dot."), reservedPath(root, "names/dot")) {
		t.Error("taken for the other file")
	}
	folder := reservedPath(root, "names/folder.")
	if place, err := folderBehind(folder); err != nil || filepath.Base(place) != "folder." {
		t.Errorf("%q leads to %q %v", folder, place, err)
	}
}

// A manifest of an older agent can hold the content of another file with the
// size and time of this one.
func TestReservedNamesReused(t *testing.T) {
	root := t.TempDir()
	createReservedNames(t, root)
	for _, name := range []string{"names/dot.", "names/dot"} {
		p := reservedPath(root, name)
		info, err := literalpath.Lstat(p)
		mustKind(t, err)
		right, err := sha256File(p)
		mustKind(t, err)
		changed := literalpath.For(p) != p
		if changed != (runtime.GOOS == "windows" && name == "names/dot.") {
			t.Fatalf("%q: %v", p, changed)
		}
		for _, sum := range []string{right, strings.Repeat("0", 64)} {
			// As read live and from a shadow copy.
			for _, f := range []backupFile{{sourcePath: p}, {sourcePath: literalpath.For(p), originalPath: p}} {
				f.size, f.modTime = info.Size(), info.ModTime()
				want := decideReference
				if changed && sum != right {
					want = decideUpload
				}
				got, _, hashed := decideMatchedFile(f, SnapshotFile{SourcePath: p, Size: f.size, ModTime: f.modTime, Checksum: sum})
				if got != want || hashed != changed {
					t.Errorf("%q: decision %v, hashed %v", p, got, hashed)
				}
			}
		}
	}
}
