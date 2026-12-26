package backup

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/securefs"
)

const placeSnapshotID = "snap-places"

// placeSource is a file, or a link when link is set, or a folder when content
// is empty.
type placeSource struct {
	path, content, link string
	mode                os.FileMode
	lost                bool // the file is in the manifest, its object is not stored
}

// writePlaceSnapshot stores a snapshot with checksums. Entry i keeps its
// content in the object files/<i>.gz.
func writePlaceSnapshot(t *testing.T, entries []placeSource, junctions ...SnapshotJunction) *providers.LocalProvider {
	t.Helper()
	provider := privateTestLocalProvider(t, t.TempDir())
	prefix := path.Join("snapshots", placeSnapshotID)
	local := filepath.Join(t.TempDir(), "object")
	upload := func(data []byte, key string) {
		if err := os.WriteFile(local, data, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := provider.Upload(local, key); err != nil {
			t.Fatal(err)
		}
	}
	snap := Snapshot{ID: placeSnapshotID, Timestamp: time.Now().UTC(), FormatVersion: manifestFormatFidelity, Junctions: junctions}
	for i, e := range entries {
		f := SnapshotFile{SourcePath: e.path, ModTime: time.Now().UTC(), LinkTarget: e.link}
		switch {
		case e.link != "":
			f.Kind = KindSymlink
		case e.content == "":
			f.Kind, f.ModeBits = KindDir, uint32(os.ModeDir|e.mode)
		default:
			sum := sha256.Sum256([]byte(e.content))
			f.BackupPath, f.Size, f.Checksum = placeKey(i), int64(len(e.content)), hex.EncodeToString(sum[:])
			if !e.lost {
				upload([]byte(e.content), f.BackupPath)
			}
		}
		snap.Files = append(snap.Files, f)
	}
	data, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	upload(data, path.Join(prefix, "manifest.json"))
	return provider
}

func placeKey(i int) string {
	return path.Join("snapshots", placeSnapshotID, "files", fmt.Sprintf("%d.gz", i))
}

func restorePlaceSnapshot(t *testing.T, provider providers.BackupProvider, cfg RestoreConfig) *RestoreResult {
	t.Helper()
	cfg.SnapshotID = placeSnapshotID
	cfg.AllowOverwriteOriginals = true // C:\ and D:\ name no place on Linux and macOS
	if cfg.WorkRoot == "" {
		cfg.WorkRoot = t.TempDir()
	}
	res, err := RestoreFromSnapshot(provider, cfg, nil)
	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	return res
}

// foldsNames reports whether dir takes two spellings for one name.
func foldsNames(t *testing.T, dir, name, other string) bool {
	t.Helper()
	probe := filepath.Join(dir, name)
	if err := os.WriteFile(probe, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Remove(probe) }()
	_, err := os.Lstat(filepath.Join(dir, other))
	return err == nil
}

// foldingDir is a folder that does not tell upper and lower case apart.
// BREEZE_TEST_FOLDING_DIR names one where the usual volume does (Linux).
func foldingDir(t *testing.T) string {
	t.Helper()
	return namedCaseDir(t, "BREEZE_TEST_FOLDING_DIR", true)
}

// caseSensitiveDir is a folder that tells them apart.
// BREEZE_TEST_CASE_SENSITIVE_DIR names one where the usual volume does not.
func caseSensitiveDir(t *testing.T) string {
	t.Helper()
	if dir := makeCaseSensitiveDir(t); dir != "" {
		return dir
	}
	return namedCaseDir(t, "BREEZE_TEST_CASE_SENSITIVE_DIR", false)
}

func namedCaseDir(t *testing.T, env string, folds bool) string {
	t.Helper()
	dir := t.TempDir()
	if foldsNames(t, dir, "probe", "PROBE") == folds {
		return dir
	}
	if os.Getenv(env) == "" {
		t.Skipf("no such volume here; set %s", env)
	}
	dir, err := os.MkdirTemp(os.Getenv(env), "breeze-case-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if foldsNames(t, dir, "probe", "PROBE") != folds {
		t.Fatalf("%s is not such a volume", env)
	}
	return dir
}

// samePlaceNames runs a test with two sources that meet in one place: names
// that differ in case, on a target that does not tell them apart, and, on
// any target, one name on two drives.
func samePlaceNames(t *testing.T, test func(t *testing.T, target string, second func(string) string)) {
	t.Helper()
	t.Run("case", func(t *testing.T) {
		withWindowsVolumeName(t)
		test(t, foldingDir(t), func(p string) string { return "C:" + strings.ToUpper(p[2:]) })
	})
	t.Run("drives", func(t *testing.T) {
		withWindowsVolumeName(t)
		test(t, t.TempDir(), func(p string) string { return "D:" + p[2:] })
	})
}

func wantPlaceResult(t *testing.T, res *RestoreResult, status string, restored int, failed ...string) {
	t.Helper()
	if res.Status != status || res.FilesRestored != restored || res.FilesFailed != len(failed) || !slices.Equal(res.FailedFiles, failed) {
		t.Fatalf("result = %+v, want %s, %d restored, failed %q", res, status, restored, failed)
	}
}

func wantPlaceContent(t *testing.T, target, recorded, content string) {
	t.Helper()
	name := resolveTargetPath(target, recorded)
	if info, err := os.Lstat(name); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("%s = %v %v, want a file", name, info, err)
	}
	if data, err := os.ReadFile(name); err != nil || string(data) != content {
		t.Fatalf("%s = %q %v, want %q", name, data, err, content)
	}
}

// wantClash checks the one warning about second: it names both sources and
// says what to do.
func wantClash(t *testing.T, res *RestoreResult, first, second string) {
	t.Helper()
	slashes := func(p string) string { return strings.ReplaceAll(p, `\`, "/") }
	first, second = slashes(first), slashes(second)
	var found []string
	for _, w := range res.Warnings {
		w = slashes(w)
		if strings.HasPrefix(w, "could not restore "+second+": ") {
			found = append(found, w)
		}
	}
	reason := "the target folder does not tell upper and lower case apart"
	if first[:1] != second[:1] {
		reason = "files from all drives go into the same target folder"
	}
	if len(found) != 1 {
		t.Fatalf("warnings = %q, want one about %s", res.Warnings, second)
	}
	for _, want := range []string{" " + first + " ", reason, "to another folder"} {
		if !strings.Contains(found[0], want) {
			t.Errorf("warning %q does not say %q", found[0], want)
		}
	}
}

func TestRestorePlaces_SecondFileFails(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		a := "C:/s/Data/Same.bin"
		provider := writePlaceSnapshot(t, []placeSource{
			{path: a, content: "first"}, {path: "C:/s/other.txt", content: "other"}, {path: second(a), content: "second one"},
		})
		res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
		wantPlaceResult(t, res, "partial", 2, second(a))
		wantClash(t, res, a, second(a))
		wantPlaceContent(t, target, a, "first")
		if res.BytesRestored != int64(len("first")+len("other")) {
			t.Errorf("bytes restored = %d", res.BytesRestored)
		}
	})
}

// Three spellings, and the clash lies further away than one batch and one
// download window.
func TestRestorePlaces_FarApart(t *testing.T) {
	target := foldingDir(t)
	entries := []placeSource{{path: "/s/FILE.txt", content: "upper"}}
	for i := range restoreBatch + 100 {
		entries = append(entries, placeSource{path: fmt.Sprintf("/s/n%d", i), content: "n", lost: true})
	}
	entries = append(entries, placeSource{path: "/s/File.txt", content: "title"}, placeSource{path: "/s/file.txt", content: "lower"})
	res := restorePlaceSnapshot(t, writePlaceSnapshot(t, entries), RestoreConfig{TargetPath: target})
	if n := len(entries) - 1; res.FilesRestored != 1 || res.FilesFailed != n || !slices.Equal(res.FailedFiles[n-2:], []string{"/s/File.txt", "/s/file.txt"}) {
		t.Fatalf("restored %d, failed %d", res.FilesRestored, res.FilesFailed)
	}
	wantClash(t, res, "/s/FILE.txt", "/s/File.txt")
	wantClash(t, res, "/s/FILE.txt", "/s/file.txt")
	wantPlaceContent(t, target, "/s/file.txt", "upper")
}

func TestRestorePlaces_SameContentIsNoLoss(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		a := "C:/S/same.bin"
		provider := writePlaceSnapshot(t, []placeSource{{path: a, content: "same"}, {path: second(a), content: "same"}})
		res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
		wantPlaceResult(t, res, "completed", 2)
		if res.BytesRestored != 8 {
			t.Errorf("bytes restored = %d", res.BytesRestored)
		}
		for _, w := range res.Warnings {
			if strings.Contains(strings.ToLower(w), "same.bin") {
				t.Errorf("warning %q", w)
			}
		}
		wantPlaceContent(t, target, a, "same")
	})
}

// What stood in the target before is overwritten, a file of this run is not.
func TestRestorePlaces_EarlierFilesInTheTargetAreOverwritten(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		a := "C:/s/same.bin"
		old := resolveTargetPath(target, second(a))
		if err := os.MkdirAll(filepath.Dir(old), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(old, []byte("old"), 0o444); err != nil {
			t.Fatal(err)
		}
		provider := writePlaceSnapshot(t, []placeSource{{path: a, content: "first"}, {path: second(a), content: "second"}})
		for range 2 { // and so are the files of an earlier restore
			res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
			wantPlaceResult(t, res, "partial", 1, second(a))
			wantPlaceContent(t, target, a, "first")
		}
	})
}

func TestRestorePlaces_FoldersBecomeOne(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		b := second("C:/s/data/sub")
		provider := writePlaceSnapshot(t, []placeSource{
			{path: "C:/s/data/sub/a", content: "a"}, {path: b + "/b", content: "b"}, {path: b + "/c", content: "c"},
			{path: "C:/s/data", mode: 0o750}, {path: second("C:/s/data"), mode: 0o711},
		})
		res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
		wantPlaceResult(t, res, "completed", 5)
		var notes []string
		for _, w := range res.Warnings {
			if strings.Contains(w, "folder(s)") {
				notes = append(notes, strings.ReplaceAll(w, `\`, "/"))
			}
		}
		// /s, /s/data and /s/data/sub.
		if len(notes) != 1 || !strings.HasPrefix(notes[0], "3 folder(s) ") || !strings.Contains(notes[0], b+" (with C:/s/data/sub)") {
			t.Fatalf("notes = %q", notes)
		}
		for name, content := range map[string]string{"/a": "a", "/b": "b", "/c": "c"} {
			wantPlaceContent(t, target, "C:/s/data/sub"+name, content)
		}
		info, err := os.Stat(resolveTargetPath(target, "C:/s/data"))
		if err != nil {
			t.Fatal(err)
		}
		if filepath.Separator == '/' && info.Mode().Perm() != 0o750 {
			t.Errorf("mode = %v, want that of the first folder", info.Mode())
		}
	})
}

func TestRestorePlaces_OneSpellingMakesNoNote(t *testing.T) {
	target := foldingDir(t)
	if err := os.MkdirAll(filepath.Join(target, "S", "DATA"), 0o755); err != nil {
		t.Fatal(err)
	}
	provider := writePlaceSnapshot(t, []placeSource{{path: "/s/data/a", content: "a"}, {path: "/s/data/b", content: "b"}, {path: "/s/data", mode: 0o755}})
	res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
	wantPlaceResult(t, res, "completed", 3)
	for _, w := range res.Warnings {
		if strings.Contains(w, "folder(s)") {
			t.Errorf("warning %q", w)
		}
	}
}

// The case of a drive letter makes no other source.
func TestRestorePlaces_OneDriveTwoSpellings(t *testing.T) {
	withWindowsVolumeName(t)
	target := t.TempDir()
	provider := writePlaceSnapshot(t, []placeSource{{path: "C:/s/a", content: "a"}, {path: "c:/s/b", content: "b"}, {path: "c:/s", mode: 0o755}, {path: "c:/s/a", content: "later"}})
	res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
	wantPlaceResult(t, res, "completed", 4)
	for _, w := range res.Warnings {
		if strings.Contains(w, "folder(s)") {
			t.Errorf("warning %q", w)
		}
	}
	wantPlaceContent(t, target, "C:/s/a", "later")
}

func TestRestorePlaces_Links(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		a, same := "C:/s/link", "C:/s/same"
		provider := writePlaceSnapshot(t, []placeSource{
			{path: a, link: "one"}, {path: second(a), link: "two"},
			{path: same, link: "one"}, {path: second(same), link: "one"},
		})
		for range 2 { // the second run finds the links of the first
			res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
			wantPlaceResult(t, res, "partial", 3, second(a))
			wantClash(t, res, a, second(a))
			for _, p := range []string{a, same} {
				if got, err := os.Readlink(resolveTargetPath(target, p)); err != nil || got != "one" {
					t.Fatalf("link %s = %q %v", p, got, err)
				}
			}
		}
	})
}

// A link on the place of a file. Names that differ in case may be the link
// and the content behind it (restore_links.go), so that link is left out
// with a note. Another drive is another item, so that link fails.
func TestRestorePlaces_LinkAndFile(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		a := "C:/s/item"
		provider := writePlaceSnapshot(t, []placeSource{{path: second(a), link: "elsewhere"}, {path: a, content: "file"}})
		res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
		if second(a)[:1] == "C" && restoreNameFold != nil {
			wantPlaceResult(t, res, "completed", 1)
			wantLinkNotes(t, res, []string{second(a)}, nil)
		} else {
			wantPlaceResult(t, res, "partial", 1, second(a))
			wantClash(t, res, a, second(a))
		}
		wantPlaceContent(t, target, a, "file")
	})
}

func TestRestorePlaces_FileAndFolder(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		file, folder := "C:/s/item", second("C:/s/item")
		t.Run("file first", func(t *testing.T) {
			provider := writePlaceSnapshot(t, []placeSource{{path: file, content: "file"}, {path: folder + "/deep/x", content: "x"}, {path: folder, mode: 0o755}})
			res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
			wantPlaceResult(t, res, "partial", 1, folder+"/deep/x", folder)
			wantClash(t, res, file, folder+"/deep/x")
			wantClash(t, res, file, folder)
			wantPlaceContent(t, target, file, "file")
		})
		file, folder = "C:/s/other", second("C:/s/other")
		t.Run("folder first", func(t *testing.T) {
			provider := writePlaceSnapshot(t, []placeSource{{path: folder + "/x", content: "x"}, {path: file, content: "file"}})
			res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
			wantPlaceResult(t, res, "partial", 1, file)
			wantClash(t, res, folder, file)
			wantPlaceContent(t, target, folder+"/x", "x")
		})
	})
}

// A run that stopped after the first file leaves it for the next run, which
// neither takes it for a clash nor misses the real one.
func TestRestorePlaces_Resume(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		defer setRestoreConcurrencyForTest(1)()
		a := "C:/s/same.bin"
		provider := writePlaceSnapshot(t, []placeSource{{path: a, content: "first"}, {path: "C:/s/other", content: "other"}, {path: second(a), content: "second"}})
		cfg := RestoreConfig{SnapshotID: placeSnapshotID, TargetPath: target, WorkRoot: t.TempDir(), AllowOverwriteOriginals: true}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		res, err := RestoreFromSnapshotContext(ctx, provider, cfg, func(phase string, current, _ int64, _ string) {
			if phase == "restoring" && current == 1 {
				cancel()
			}
		})
		if err != nil || res.FilesRestored != 1 {
			t.Fatalf("first run = %+v %v", res, err)
		}
		for range 2 {
			skipped := 0
			res, err = RestoreFromSnapshot(provider, cfg, func(_ string, _, _ int64, message string) {
				if message == "skipped (resumed): "+a {
					skipped++
				}
			})
			if err != nil || skipped != 1 {
				t.Fatalf("resumed run = %+v %v, skipped %d", res, err, skipped)
			}
			wantPlaceResult(t, res, "partial", 2, second(a))
			wantClash(t, res, a, second(a))
			wantPlaceContent(t, target, a, "first")
		}
	})
}

// The first file failed, so the second one is there. Trying again must not
// put the first one over it.
func TestRestorePlaces_ResumeKeepsTheSecondFile(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		a := "C:/s/same.bin"
		provider := writePlaceSnapshot(t, []placeSource{{path: a, content: "first"}, {path: second(a), content: "second"}})
		missing := filepath.Join(t.TempDir(), "object")
		if err := provider.Download(placeKey(0), missing); err != nil {
			t.Fatal(err)
		}
		if err := provider.Delete(placeKey(0)); err != nil {
			t.Fatal(err)
		}
		cfg := RestoreConfig{TargetPath: target, WorkRoot: t.TempDir()}
		wantPlaceResult(t, restorePlaceSnapshot(t, provider, cfg), "partial", 1, a)
		if err := provider.Upload(missing, placeKey(0)); err != nil {
			t.Fatal(err)
		}
		res := restorePlaceSnapshot(t, provider, cfg)
		wantPlaceResult(t, res, "partial", 1, a)
		wantClash(t, res, second(a), a)
		wantPlaceContent(t, target, a, "second")
	})
}

// An older agent wrote both files and kept the last one.
func TestRestorePlaces_ResumeAfterAnOlderAgent(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		a := "C:/s/same.bin"
		provider := writePlaceSnapshot(t, []placeSource{{path: a, content: "1111"}, {path: second(a), content: "2222"}})
		cfg := RestoreConfig{SnapshotID: placeSnapshotID, TargetPath: target, WorkRoot: t.TempDir(), AllowOverwriteOriginals: true}
		stage, err := restoreStagingDir(cfg, filepath.Join(cfg.WorkRoot, "restore-work"))
		if err != nil {
			t.Fatal(err)
		}
		file := resolveTargetPath(target, a)
		for _, dir := range []string{stage, filepath.Dir(file)} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(file, []byte("2222"), 0o600); err != nil {
			t.Fatal(err)
		}
		tracker := openResumeTracker(stage, placeSnapshotID)
		tracker.markCompleted(placeKey(0), 4)
		tracker.markCompleted(placeKey(1), 4)
		tracker.close()
		res := restorePlaceSnapshot(t, provider, cfg)
		wantPlaceResult(t, res, "partial", 1, a)
		wantClash(t, res, second(a), a)
		wantPlaceContent(t, target, a, "2222")
	})
}

func TestRestorePlaces_CaseSensitiveTargetKeepsBoth(t *testing.T) {
	target := caseSensitiveDir(t)
	provider := writePlaceSnapshot(t, []placeSource{
		{path: "/Data/Same.bin", content: "first"}, {path: "/data/Same.bin", content: "second"},
		{path: "/FILE.txt", content: "upper"}, {path: "/file.txt", content: "lower"},
	})
	for range 2 {
		res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
		wantPlaceResult(t, res, "completed", 4)
		for _, w := range res.Warnings {
			if strings.Contains(w, "folder(s)") {
				t.Errorf("warning %q", w)
			}
		}
		wantPlaceContent(t, target, "/Data/Same.bin", "first")
		wantPlaceContent(t, target, "/data/Same.bin", "second")
		wantPlaceContent(t, target, "/FILE.txt", "upper")
		wantPlaceContent(t, target, "/file.txt", "lower")
	}
}

// One name in two Unicode forms: the volume decides whether that is one
// place (APFS) or two (ext4, NTFS).
func TestRestorePlaces_UnicodeForms(t *testing.T) {
	target := t.TempDir()
	composed, decomposed := "/s/caf\u00e9", "/s/cafe\u0301"
	provider := writePlaceSnapshot(t, []placeSource{{path: composed, content: "first"}, {path: decomposed, content: "second"}})
	folds := foldsNames(t, target, path.Base(composed), path.Base(decomposed))
	res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
	wantPlaceContent(t, target, composed, "first")
	if !folds {
		wantPlaceResult(t, res, "completed", 2)
		wantPlaceContent(t, target, decomposed, "second")
		return
	}
	wantPlaceResult(t, res, "partial", 1, decomposed)
	if n := len(res.Warnings); n == 0 || !strings.Contains(res.Warnings[n-1], "the target folder takes the two names for one") {
		t.Fatalf("warnings = %q", res.Warnings)
	}
}

// The fault as it was found: a backup of a folder that tells upper and lower
// case apart, restored into one that does not. Hard links are backed up as
// files of their own.
func TestRestorePlaces_BackupOfACaseSensitiveFolder(t *testing.T) {
	source, target := caseSensitiveDir(t), foldingDir(t)
	for own, dir := range map[string]string{"own-1": "Data", "own-2": "data"} {
		sub := filepath.Join(source, dir)
		if err := os.Mkdir(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		createTempFile(t, sub, "Same.bin", "from "+dir)
		createTempFile(t, sub, own, dir)
	}
	createTempFile(t, source, "FILE.txt", "upper")
	createTempFile(t, source, "file.txt", "lower")
	createTempFile(t, source, "Hard", "hard")
	if err := os.Link(filepath.Join(source, "Hard"), filepath.Join(source, "hard")); err != nil {
		t.Fatal(err)
	}
	provider := privateTestLocalProvider(t, t.TempDir())
	job, err := NewBackupManager(BackupConfig{Provider: provider, StagingDir: t.TempDir(), Paths: []string{source}}).RunBackupContext(context.Background(), nil)
	if err != nil || job.Snapshot == nil {
		t.Fatalf("backup = %+v %v", job, err)
	}
	res, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: job.Snapshot.ID, TargetPath: target, WorkRoot: t.TempDir()}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != "partial" || res.FilesRestored != 6 || res.FilesFailed != 2 || len(res.FailedFiles) != 2 {
		t.Fatalf("result = %+v", res)
	}
	for name, content := range map[string]string{
		"Data/Same.bin": "from Data", "data/Same.bin": "from data", "FILE.txt": "upper", "file.txt": "lower",
		"Data/own-1": "Data", "data/own-2": "data", "Hard": "hard", "hard": "hard",
	} {
		if recorded := filepath.Join(source, filepath.FromSlash(name)); !slices.Contains(res.FailedFiles, recorded) {
			wantPlaceContent(t, target, recorded, content)
		}
	}
}

// A folder that must stay restricted keeps that, whatever the permissions of
// the other folder that has the same place.
func TestRestorePlaces_RestrictedFolderStaysRestricted(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		f := &fakeSDPlatform{applies: map[string]int{}}
		installFakeSDPlatform(t, f, nil)
		open, restricted := "C:/s/data", second("C:/s/data")
		snap := Snapshot{ID: placeSnapshotID, Timestamp: time.Now().UTC(), SecurityDescriptors: encSDs("known", "foreign-owner"), Files: []SnapshotFile{
			{SourcePath: open, Kind: KindDir, SDIndex: 1}, {SourcePath: restricted, Kind: KindDir, SDIndex: 2},
		}}
		data, err := json.Marshal(snap)
		if err != nil {
			t.Fatal(err)
		}
		provider := newScriptedDownloadProvider(t, placeSnapshotID, 1)
		provider.manifest = data
		res := restorePlaceSnapshot(t, provider, RestoreConfig{TargetPath: target})
		wantPlaceResult(t, res, "completed", 2)
		if f.applies["quarantine"] == 0 || f.applies["captured:known"] != 0 {
			t.Fatalf("applied = %v", f.applies)
		}
	})
}

// Junctions come last and never replace anything. The second one fails, and
// the warning names the first.
func TestRestorePlaces_Junctions(t *testing.T) {
	stubJunctionInstall(t, nil, nil)
	installJunction = func(base, relative, target string, _ uint32) ([]error, error) {
		name := filepath.Join(base, relative)
		if there, err := os.Readlink(name); err == nil && there != target {
			return nil, fmt.Errorf("%s exists and is a junction to %q", relative, there)
		} else if err == nil {
			return nil, nil
		}
		return nil, os.Symlink(target, name)
	}
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		a := "C:/s/jump"
		if err := os.Mkdir(filepath.Join(target, "s"), 0o755); err != nil {
			t.Fatal(err)
		}
		places, err := newRestorePlaces(t.TempDir(), target)
		if err != nil {
			t.Fatal(err)
		}
		defer places.close()
		res := &RestoreResult{}
		restoreJunctions(target, []SnapshotJunction{
			{SourcePath: a, Target: `C:\one`}, {SourcePath: second(a), Target: second(a)[:1] + `:\two`},
		}, true, nil, places, res)
		if res.FilesRestored != 1 || !slices.Equal(res.FailedFiles, []string{second(a)}) {
			t.Fatalf("result = %+v", res)
		}
		wantClash(t, res, a, second(a))
	})
}

// Where identities do not last, or there are none, the folded name finds the
// other entry.
func TestRestorePlaces_WithoutIdentity(t *testing.T) {
	samePlaceNames(t, func(t *testing.T, target string, second func(string) string) {
		places, err := newRestorePlaces(t.TempDir(), target)
		if err != nil {
			t.Fatal(err)
		}
		defer places.close()
		createTempFile(t, target, "file", "x")
		there, err := securefs.Inspect(target, "file")
		if err != nil {
			t.Fatal(err)
		}
		for _, id := range []securefs.FileID{{}, {Volume: 1, Index: [16]byte{1}}} {
			places.put(placeEntry, "file", id, placeRecord{kind: securefs.ItemFile, path: "C:/file"})
			r, err := places.other(placeEntry, second("C:/file"), stripVolumeAndLeadingSeparators(second("C:/file")), there)
			if err != nil || r == nil || r.path != "C:/file" {
				t.Fatalf("other = %+v %v", r, err)
			}
		}
	})
}

// An identity can be used again after its item is gone. A record that no
// longer fits is no clash.
func TestRestorePlaces_RecordOfAnItemThatIsGone(t *testing.T) {
	target := t.TempDir()
	places, err := newRestorePlaces(t.TempDir(), target)
	if err != nil {
		t.Fatal(err)
	}
	defer places.close()
	createTempFile(t, target, "new", "x")
	there, err := securefs.Inspect(target, "new")
	if err != nil {
		t.Fatal(err)
	}
	places.put(placeEntry, "gone", there.ID, placeRecord{kind: securefs.ItemFile, path: "/gone"})
	for _, again := range []bool{false, true} { // then another file has the old name
		if again {
			createTempFile(t, target, "gone", "x")
		}
		if r, err := places.other(placeEntry, "/new", "new", there); r != nil || err != nil {
			t.Fatalf("other = %+v %v", r, err)
		}
	}
}

// Without its index the restore cannot tell its own files. It then changes
// nothing that is there, and ends with an error.
func TestRestorePlaces_IndexFailureEndsTheRestore(t *testing.T) {
	target, scratch := t.TempDir(), t.TempDir()
	createTempFile(t, target, "file", "old")
	places, err := newRestorePlaces(scratch, target)
	if err != nil {
		t.Fatal(err)
	}
	places.put(placeEntry, "other", securefs.FileID{}, placeRecord{kind: securefs.ItemFile, path: "/other"})
	places.close()
	places.put(placeEntry, "file", securefs.FileID{}, placeRecord{kind: securefs.ItemFile, path: "/file"})
	staged := filepath.Join(scratch, "staged")
	if err := os.WriteFile(staged, []byte("new"), 0o600); err != nil {
		t.Fatal(err)
	}
	at := &securefs.Placement{Check: places.check(placeEntry, "/FILE", "file")}
	if _, err := securefs.InstallFileWithSecurityProgress(target, "file", staged, 0, time.Time{}, nil, 0, nil, nil, at); err == nil || places.failure() == nil {
		t.Fatalf("install = %v, failure = %v", err, places.failure())
	}
	if data, err := os.ReadFile(filepath.Join(target, "file")); err != nil || string(data) != "old" {
		t.Fatalf("file = %q %v", data, err)
	}
	if !strings.Contains(places.failure().Error(), "Check free space") {
		t.Errorf("failure = %v", places.failure())
	}
}

// Names with nothing in common, as a short name on Windows: the identity
// finds the other entry.
func TestRestorePlaces_ByIdentity(t *testing.T) {
	target := t.TempDir()
	places, err := newRestorePlaces(t.TempDir(), target)
	if err != nil {
		t.Fatal(err)
	}
	defer places.close()
	createTempFile(t, target, "long file name", "x")
	if err := os.Link(filepath.Join(target, "long file name"), filepath.Join(target, "LONGFI~1")); err != nil {
		t.Fatal(err)
	}
	there, err := securefs.Inspect(target, "LONGFI~1")
	if err != nil {
		t.Fatal(err)
	}
	places.put(placeEntry, "long file name", there.ID, placeRecord{kind: securefs.ItemFile, path: "/long file name"})
	err = places.check(placeEntry, "/LONGFI~1", "LONGFI~1")(there)
	if want := "could not restore /LONGFI~1: /long file name is already in its place, and the target folder takes the two names for one."; !strings.HasPrefix(places.explain("/LONGFI~1", "LONGFI~1", securefs.ItemFile, err), want) {
		t.Fatalf("err = %v, warning = %q", err, places.explain("/LONGFI~1", "LONGFI~1", securefs.ItemFile, err))
	}
}

// The first file grew since it was restored. It still is that file.
func TestRestorePlaces_FirstFileChangedSince(t *testing.T) {
	target := t.TempDir()
	places, err := newRestorePlaces(t.TempDir(), target)
	if err != nil {
		t.Fatal(err)
	}
	defer places.close()
	createTempFile(t, target, "file", "x")
	now, err := securefs.Inspect(target, "file")
	if err != nil {
		t.Fatal(err)
	}
	places.put(placeEntry, "file", now.ID, placeRecord{kind: securefs.ItemFile, path: "/file"})
	createTempFile(t, target, "file", "and more")
	if err := places.check(placeEntry, "/other", "other")(now); err == nil {
		t.Fatal("not taken for the first file")
	}
}

// A folder that shares its place and fails for a reason of its own says so.
func TestRestorePlaces_FolderFailureIsNoClash(t *testing.T) {
	target := t.TempDir()
	places, err := newRestorePlaces(t.TempDir(), target)
	if err != nil {
		t.Fatal(err)
	}
	defer places.close()
	if err := os.Mkdir(filepath.Join(target, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	places.folders("C:/data", "data")
	withWindowsVolumeName(t)
	if w := places.explain("D:/data", "data", securefs.ItemDir, os.ErrPermission); w != "" {
		t.Fatalf("warning = %q", w)
	}
	if w := places.explain("D:/data", "data", securefs.ItemLink, os.ErrPermission); w == "" {
		t.Fatal("no warning for a link in the place of a folder")
	}
}
