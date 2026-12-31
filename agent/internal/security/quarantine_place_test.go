package security

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// placeFile writes a file with exactly this mode.
func placeFile(t *testing.T, path, content string, mode os.FileMode) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	return path
}

// writableForAll makes sure that no link in dir is an administrator's own,
// also when the tests run as root.
func writableForAll(t *testing.T, dir string) {
	t.Helper()
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
}

func holds(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != want {
		t.Fatalf("%s holds %q, want %q", path, got, want)
	}
}

// quarantined moves path to the agent's own quarantine folder, a private one
// for each call.
func quarantined(t *testing.T, path string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "own")
	previous := ownQuarantineDir
	ownQuarantineDir = func() string { return dir }
	t.Cleanup(func() { ownQuarantineDir = previous })
	return quarantinedIn(t, path, dir)
}

func quarantinedIn(t *testing.T, path, dir string) string {
	t.Helper()
	dest, err := QuarantineThreat(Threat{Name: "T", Path: path}, dir)
	if err != nil {
		t.Fatal(err)
	}
	return dest
}

// namesIn lists what a folder holds; nothing for a folder that is not there.
func namesIn(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

func holdsOnly(t *testing.T, dir string, want ...string) {
	t.Helper()
	if got := namesIn(t, dir); !slices.Equal(got, want) {
		t.Errorf("%s holds %q, want %q", dir, got, want)
	}
}

// during runs do once, at the point that hook marks.
func during(t *testing.T, hook *func(), do func()) {
	t.Helper()
	*hook = func() {
		*hook = nil
		do()
	}
	t.Cleanup(func() {
		if *hook != nil {
			t.Error("the point was not reached")
		}
		*hook = nil
	})
}

// stillQuarantined checks that the payload and its manifest are complete.
func stillQuarantined(t *testing.T, dest string) {
	t.Helper()
	for _, path := range []string{dest, dest + ".json"} {
		if _, err := os.Stat(path); err != nil {
			t.Errorf("the quarantined copy is gone: %v", err)
		}
	}
}

func refusedRestore(t *testing.T, source, target, want string) {
	t.Helper()
	_, err := RestoreQuarantined(source, target)
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("restore: %v, want %q", err, want)
	}
}

func TestFilePlaceRestoreLeavesWhatIsThere(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "report.doc"), "old", 0o644)
	dest := quarantined(t, file)
	placeFile(t, file, "new work", 0o644)
	refusedRestore(t, dest, file, "there is already a file at "+file)
	holds(t, file, "new work")
	stillQuarantined(t, dest)

	// Out of the way, the same restore works.
	if err := os.Rename(file, file+".new"); err != nil {
		t.Fatal(err)
	}
	if _, err := RestoreQuarantined(dest, file); err != nil {
		t.Fatal(err)
	}
	holds(t, file, "old")
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatalf("the quarantined copy is still there: %v", err)
	}

	// A folder with that name is in the way as well.
	dest = quarantined(t, file)
	if err := os.Mkdir(file, 0o755); err != nil {
		t.Fatal(err)
	}
	refusedRestore(t, dest, file, "there is already a folder at "+file)
	stillQuarantined(t, dest)
}

func TestFilePlaceRestoreRefusesAFolderThatIsALink(t *testing.T) {
	requireSymlinks(t)
	for _, name := range []string{"direct parent", "further up"} {
		t.Run(name, func(t *testing.T) {
			root, other := t.TempDir(), t.TempDir()
			file := placeFile(t, filepath.Join(root, "user", "Downloads", "tool.bin"), "mine", 0o755)
			dest := quarantined(t, file)
			link, target := filepath.Dir(file), other
			if name == "further up" {
				link = filepath.Dir(link)
				if err := os.Mkdir(filepath.Join(other, "Downloads"), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.RemoveAll(link); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, link); err != nil {
				t.Fatal(err)
			}
			writableForAll(t, filepath.Dir(link))
			refusedRestore(t, dest, file, "is a link to another place")
			for _, path := range []string{filepath.Join(other, "tool.bin"), filepath.Join(other, "Downloads", "tool.bin")} {
				if _, err := os.Lstat(path); !os.IsNotExist(err) {
					t.Errorf("a file was written to %s: %v", path, err)
				}
			}
			stillQuarantined(t, dest)
		})
	}
}

func TestFilePlaceRestoreLeavesNothingWhenTheCopyIsDamaged(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantined(t, file)
	if err := os.WriteFile(dest, []byte("something else"), 0o600); err != nil {
		t.Fatal(err)
	}
	refusedRestore(t, dest, file, "does not match")
	holdsOnly(t, filepath.Dir(file))
	stillQuarantined(t, dest)
}

func TestFilePlaceRestoreWithoutManifestLeavesWhatIsThere(t *testing.T) {
	root := t.TempDir()
	entry := placeFile(t, filepath.Join(root, "q", "sample.bin-1750000000"), "legacy", 0o600)
	target := placeFile(t, filepath.Join(root, "docs", "sample.bin"), "new work", 0o644)
	refusedRestore(t, entry, target, "there is already a file at "+target)
	holds(t, target, "new work")
	holds(t, entry, "legacy")
}

func TestFilePlaceQuarantineAndRemoveRefuseALink(t *testing.T) {
	requireSymlinks(t)
	root, other := t.TempDir(), t.TempDir()
	placeFile(t, filepath.Join(other, "tool.bin"), "other", 0o644)
	folderLink := filepath.Join(root, "Downloads")
	if err := os.Symlink(other, folderLink); err != nil {
		t.Fatal(err)
	}
	fileLink := filepath.Join(root, "tool.bin")
	if err := os.Symlink(filepath.Join(other, "tool.bin"), fileLink); err != nil {
		t.Fatal(err)
	}
	writableForAll(t, root)
	for path, want := range map[string]string{
		filepath.Join(folderLink, "tool.bin"): "is a link to another place",
		fileLink:                              "is not a file",
	} {
		q := filepath.Join(t.TempDir(), "q")
		if _, err := QuarantineThreat(Threat{Name: "T", Path: path}, q); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("quarantine %s: %v, want %q", path, err, want)
		}
		if entries, _ := os.ReadDir(q); len(entries) != 0 {
			t.Errorf("the quarantine folder holds %v", entries)
		}
		if err := RemoveThreat(Threat{Path: path}); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("remove %s: %v, want %q", path, err, want)
		}
	}
	holds(t, filepath.Join(other, "tool.bin"), "other")
	if _, err := os.Lstat(fileLink); err != nil {
		t.Fatal(err)
	}
}

// An agent before 0.134.0 wrote no mode and owner into the manifest.
func TestFilePlaceRestoreWithoutARecordedMode(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "bin", "tool"), "x", 0o755)
	dest := quarantined(t, file)
	raw, err := os.ReadFile(dest + ".json")
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"mode", "uid", "gid"} {
		if _, ok := fields[name]; !ok && runtime.GOOS != "windows" {
			t.Errorf("the manifest has no %s: %s", name, raw)
		}
		delete(fields, name)
	}
	if raw, err = json.Marshal(fields); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest+".json", raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := RestoreQuarantined(dest, file); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(file); err != nil || (runtime.GOOS != "windows" && info.Mode() != 0o600) {
		t.Errorf("mode %v (%v)", info.Mode(), err)
	}
}

// The payload is encoded, and only its manifest says so.
func TestFilePlaceRestoreNeedsTheManifestOfTheCopy(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantined(t, file)
	if err := os.Remove(dest + ".json"); err != nil {
		t.Fatal(err)
	}
	refusedRestore(t, dest, file, "the record of the quarantined file is missing")
	holdsOnly(t, filepath.Dir(file))
	holdsOnly(t, filepath.Dir(dest), filepath.Base(dest))
}

// The file has its name only when it is complete.
func TestFilePlaceRestoreNamesTheFileWhenItIsComplete(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantined(t, file)
	during(t, &testHookBeforeRestoredName, func() {
		holdsOnly(t, filepath.Dir(file), restoreTempName(dest))
		holds(t, filepath.Join(filepath.Dir(file), restoreTempName(dest)), "content")
		// A second request for the same copy leaves the first one alone.
		refusedRestore(t, dest, file, "is being restored already")
	})
	if _, err := RestoreQuarantined(dest, file); err != nil {
		t.Fatal(err)
	}
	holds(t, file, "content")
	holdsOnly(t, filepath.Dir(file), "tool.bin")
	holdsOnly(t, filepath.Dir(dest))
}

// What the agent left when it was stopped does not stand in the way.
func TestFilePlaceRestoreCanBeRepeatedAfterAStop(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantined(t, file)
	placeFile(t, filepath.Join(filepath.Dir(file), restoreTempName(dest)), "con", 0o600)
	placeFile(t, filepath.Join(filepath.Dir(file), restoreTempName(dest+"2")), "of another copy", 0o600)
	if _, err := RestoreQuarantined(dest, file); err != nil {
		t.Fatal(err)
	}
	holds(t, file, "content")
	holdsOnly(t, filepath.Dir(file), restoreTempName(dest+"2"), "tool.bin")

	// Stopped after the payload was removed: the manifest alone is left.
	file = placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest = quarantined(t, file)
	during(t, &testHookBeforeManifestRemoved, func() { holdsOnly(t, filepath.Dir(dest), filepath.Base(dest)+".json") })
	if _, err := RestoreQuarantined(dest, file); err != nil {
		t.Fatal(err)
	}
}

// restoredButKept restores dest and puts back the named entries of the
// quarantine folder: what is there when the agent stopped before it removed
// them, and its result never arrived.
func restoredButKept(t *testing.T, dest, file string, kept ...string) {
	t.Helper()
	entries := map[string][]byte{}
	for _, path := range kept {
		content, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		entries[path] = content
	}
	if _, err := RestoreQuarantined(dest, file); err != nil {
		t.Fatal(err)
	}
	for path, content := range entries {
		placeFile(t, path, string(content), 0o600)
	}
}

// A restore that put the file back is finished by the next one.
func TestFilePlaceRestoreFinishesWhatAnEarlierOneDid(t *testing.T) {
	for name, kept := range map[string][]string{"copy and record": {"", ".json"}, "record alone": {".json"}} {
		t.Run(name, func(t *testing.T) {
			file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
			dest := quarantined(t, file)
			var entries []string
			for _, ending := range kept {
				entries = append(entries, dest+ending)
			}
			restoredButKept(t, dest, file, entries...)
			before, err := os.Stat(file)
			if err != nil {
				t.Fatal(err)
			}
			placeFile(t, filepath.Join(filepath.Dir(file), restoreTempName(dest)), "content", 0o600)

			if _, err := RestoreQuarantined(dest, file); err != nil {
				t.Fatal(err)
			}
			after, err := os.Stat(file)
			if err != nil || !os.SameFile(before, after) {
				t.Errorf("the file is another one now: %v", err)
			}
			holds(t, file, "content")
			holdsOnly(t, filepath.Dir(file), "tool.bin")
			holdsOnly(t, filepath.Dir(dest))
		})
	}
}

// Without the copy, only the file with the recorded content ends a restore.
func TestFilePlaceRestoreWithoutTheCopyLeavesWhatIsThere(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantined(t, file)
	restoredButKept(t, dest, file, dest+".json")
	placeFile(t, file, "changed", 0o644)
	refusedRestore(t, dest, file, "is gone")
	holds(t, file, "changed")
	holdsOnly(t, filepath.Dir(dest), filepath.Base(dest)+".json")

	if err := os.RemoveAll(filepath.Dir(file)); err != nil {
		t.Fatal(err)
	}
	refusedRestore(t, dest, file, "is gone")
	holdsOnly(t, filepath.Dir(filepath.Dir(file)))
	holdsOnly(t, filepath.Dir(dest), filepath.Base(dest)+".json")
}

func TestFilePlaceRestoreDoesNotTakeALinkForTheFile(t *testing.T) {
	requireSymlinks(t)
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantined(t, file)
	same := placeFile(t, filepath.Join(t.TempDir(), "same.bin"), "content", 0o644)
	if err := os.Symlink(same, file); err != nil {
		t.Fatal(err)
	}
	refusedRestore(t, dest, file, "there is already a file at "+file)
	stillQuarantined(t, dest)
}

func TestFilePlaceRestoreSaysThatNothingIsLeft(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantined(t, file)
	restoredButKept(t, dest, file)
	_, err := RestoreQuarantined(dest, file)
	if err == nil || !strings.Contains(err.Error(), "neither the quarantined copy nor its record") || strings.Contains(err.Error(), "stays in quarantine") {
		t.Fatalf("restore: %v", err)
	}
	holds(t, file, "content")
}

func TestFilePlaceRestoreLeavesAFileThatAppearsMeanwhile(t *testing.T) {
	for _, links := range []bool{true, false} {
		if !links {
			withoutHardLinks(t)
		}
		file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
		dest := quarantined(t, file)
		during(t, &testHookBeforeRestoredName, func() { placeFile(t, file, "new work", 0o644) })
		refusedRestore(t, dest, file, "there is already a file at "+file)
		holds(t, file, "new work")
		holdsOnly(t, filepath.Dir(file), "tool.bin")
		stillQuarantined(t, dest)
	}
}

// withoutHardLinks stands for a volume where a file has one name, such as FAT.
func withoutHardLinks(t *testing.T) {
	t.Helper()
	previous := nameRestoredFile
	nameRestoredFile = func(*tools.PlainFolder, *tools.PlainFolder, os.FileInfo) error { return errors.ErrUnsupported }
	t.Cleanup(func() { nameRestoredFile = previous })
}

func TestFilePlaceRestoreOnAVolumeWithoutHardLinks(t *testing.T) {
	withoutHardLinks(t)
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantined(t, file)
	if _, err := RestoreQuarantined(dest, file); err != nil {
		t.Fatal(err)
	}
	holds(t, file, "content")
	holdsOnly(t, filepath.Dir(file), "tool.bin")
	holdsOnly(t, filepath.Dir(dest))
}

// A copy in another folder is judged like any file on the way.
func TestFilePlaceRestoreRefusesACopyBehindALink(t *testing.T) {
	requireSymlinks(t)
	root := t.TempDir()
	file := placeFile(t, filepath.Join(root, "docs", "tool.bin"), "content", 0o644)
	dest := quarantinedIn(t, file, filepath.Join(root, "kept"))
	if err := os.Symlink("kept", filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	writableForAll(t, root)
	refusedRestore(t, filepath.Join(root, "link", filepath.Base(dest)), file, "is a link to another place")
	holdsOnly(t, filepath.Dir(file))
	stillQuarantined(t, dest)

	// An entry without a manifest is opened the same way.
	placeFile(t, filepath.Join(root, "kept", "legacy.bin"), "legacy", 0o600)
	refusedRestore(t, filepath.Join(root, "link", "legacy.bin"), file, "is a link to another place")
	holdsOnly(t, filepath.Dir(file))
}

// When the original stays, the copy goes.
func TestFilePlaceQuarantineLeavesNoCopyWhenTheFileStays(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dir := filepath.Join(t.TempDir(), "q")
	during(t, &testHookBeforeOriginalRemoved, func() {
		if got := namesIn(t, dir); len(got) != 2 {
			t.Errorf("the copy and its manifest: %q", got)
		}
		if err := os.Rename(file, file+".old"); err != nil {
			t.Fatal(err)
		}
		placeFile(t, file, "new work", 0o644)
	})
	if _, err := QuarantineThreat(Threat{Name: "T", Path: file}, dir); err == nil || !strings.Contains(err.Error(), "was replaced during the operation") {
		t.Fatalf("%v", err)
	}
	holds(t, file, "new work")
	holdsOnly(t, dir)
}

func TestFilePlaceQuarantineWritesItsCopyToANewFile(t *testing.T) {
	dir := t.TempDir()
	taken := placeFile(t, filepath.Join(dir, "tool.bin-1.bqz"), "another copy", 0o644)
	if _, err := writeQuarantinePayload(taken, strings.NewReader("content")); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("%v", err)
	}
	holds(t, taken, "another copy")
	fresh := filepath.Join(dir, "tool.bin-2.bqz")
	if _, err := writeQuarantinePayload(fresh, strings.NewReader("content")); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(fresh); err != nil || (runtime.GOOS != "windows" && info.Mode() != 0o600) {
		t.Errorf("mode %v (%v)", info.Mode(), err)
	}
}

func TestFilePlaceQuarantineShortensAVeryLongName(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{strings.Repeat("a", 251) + ".exe", strings.Repeat("ä", 120) + ".exe"} {
		file := placeFile(t, filepath.Join(dir, name), "content", 0o644)
		dest := quarantined(t, file)
		if base := filepath.Base(dest); !utf8.ValidString(base) || !strings.HasPrefix(name, base[:strings.LastIndexByte(base, '-')]) {
			t.Errorf("the copy of %s is %s", name, base)
		}
		if _, err := RestoreQuarantined(dest, file); err != nil {
			t.Fatal(err)
		}
		holds(t, file, "content")
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
}
