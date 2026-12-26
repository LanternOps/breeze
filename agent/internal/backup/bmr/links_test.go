package bmr

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// linkFile is one manifest entry: content for a file, link for a symlink,
// neither for a folder.
type linkFile struct{ path, content, link string }

// recoverLinks stores a snapshot with entries in the given order and runs a
// whole recovery of it.
func recoverLinks(t *testing.T, attested bool, targets map[string]string, junctions []backup.SnapshotJunction, entries ...linkFile) *RecoveryResult {
	t.Helper()
	return recoverLinksFrom(t, attested, targets, junctions, func(p providers.BackupProvider) providers.BackupProvider { return p }, entries...)
}

// recoverLinksFrom is recoverLinks with a provider around the store. Links and
// folders are the system's, as a Unix snapshot records them: the entry of one
// more folder shows that the backup went through the one that holds the
// temporary folders of the test. A snapshot with junctions is one of Windows
// and records no owner. Other owners are in carrier_owner_test.go.
func recoverLinksFrom(t *testing.T, attested bool, targets map[string]string, junctions []backup.SnapshotJunction, around func(providers.BackupProvider) providers.BackupProvider, entries ...linkFile) *RecoveryResult {
	t.Helper()
	const id = "snap-links"
	fx := &recoveryFixture{baseDir: t.TempDir(), snapshotID: id}
	fx.provider = privateTestLocalProvider(t, fx.baseDir)
	snap := backup.Snapshot{ID: id, Junctions: junctions}
	var system *backup.FileOwner
	if junctions == nil {
		system = &backup.FileOwner{}
	}
	if targets == nil {
		snap.Files = append(snap.Files, backup.SnapshotFile{SourcePath: t.TempDir(), Kind: backup.KindDir, Owner: system})
	}
	for i, e := range entries {
		f := backup.SnapshotFile{SourcePath: e.path, LinkTarget: e.link}
		switch {
		case e.link != "":
			f.Kind, f.Owner = backup.KindSymlink, system
		case e.content == "":
			f.Kind, f.ModeBits, f.Owner = backup.KindDir, uint32(os.ModeDir|0o755), system
		default:
			f.BackupPath = path.Join("snapshots", id, "files", fmt.Sprintf("f%d", i))
			f.Size, f.Checksum = int64(len(e.content)), integrity.DigestBytes([]byte(e.content))
			fx.putObject(t, f.BackupPath, []byte(e.content))
		}
		snap.Files = append(snap.Files, f)
	}
	data, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	fx.putObject(t, path.Join("snapshots", id, "manifest.json"), data)
	cfg := RecoveryConfig{SnapshotID: id, TargetPaths: targets}
	if attested {
		cfg.Integrity = attestedExpectation(t, id, data)
	}
	withoutTheHost(t)
	res, err := RunRecoveryContext(context.Background(), cfg, around(fx.provider))
	if err != nil {
		t.Fatalf("recovery: %v (%+v)", err, res)
	}
	if targets == nil {
		res.FilesRestored-- // The one more folder.
	}
	return res
}

// withoutTheHost keeps a recovery of files from asking the network and the
// services of the machine that runs the tests: that takes longer than the files.
func withoutTheHost(t *testing.T) {
	t.Helper()
	restorer, network, services := newRestorerFunc, checkNetwork, runServiceProbeCommand
	t.Cleanup(func() { newRestorerFunc, checkNetwork, runServiceProbeCommand = restorer, network, services })
	newRestorerFunc = func() Restorer { return &fakeStateRestorer{} }
	checkNetwork = func() bool { return true }
	runServiceProbeCommand = func(string, ...string) ([]byte, error) { return []byte("STATE: 4 RUNNING"), nil }
}

func symlinkOrSkip(t *testing.T, target, name string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := symlinkFile(target, name); err != nil {
		t.Skipf("symlink: %v", err)
	}
}

func wantFile(t *testing.T, name, content string) {
	t.Helper()
	info, err := os.Lstat(name)
	if err != nil {
		t.Fatalf("content not restored: %v", err)
	}
	if !info.Mode().IsRegular() {
		t.Fatalf("%s is %v, want a regular file", name, info.Mode())
	}
	if data, err := os.ReadFile(name); err != nil || string(data) != content {
		t.Fatalf("%s = %q %v, want %q", name, data, err, content)
	}
}

func linkNotes(res *RecoveryResult) string {
	var out []string
	for _, w := range res.Warnings {
		if strings.Contains(w, "link(s) not recreated") || strings.Contains(w, "ordinary folder") {
			out = append(out, w)
		}
	}
	return strings.Join(out, "\n")
}

// Both an in-place recovery and one with a folder mapping, from an attested
// snapshot and from another one, in either order of the entries.
func forEachRecovery(t *testing.T, test func(t *testing.T, attested, mapped, linkFirst bool)) {
	for _, attested := range []bool{false, true} {
		for _, mapped := range []bool{false, true} {
			for _, linkFirst := range []bool{false, true} {
				t.Run(fmt.Sprintf("attested=%v mapped=%v linkFirst=%v", attested, mapped, linkFirst), func(t *testing.T) {
					test(t, attested, mapped, linkFirst)
				})
			}
		}
	}
}

// The content at a link's path comes back and stays: the link neither
// replaces it nor carries it to the place the link points at. The content
// below a link stays too where a mapping places it. In place it goes behind
// the link again, to where it came from.
func TestRecoveryLinks_ContentStaysAndLinkIsLeftOut(t *testing.T) {
	forEachRecovery(t, func(t *testing.T, attested, mapped, linkFirst bool) {
		source, outside := filepath.Join(t.TempDir(), "data"), t.TempDir()
		victim := filepath.Join(outside, "victim.txt")
		if err := os.WriteFile(victim, []byte("untouched"), 0o600); err != nil {
			t.Fatal(err)
		}
		root, targets := source, map[string]string(nil)
		if mapped {
			root = filepath.Join(t.TempDir(), "restored")
			targets = map[string]string{source: root}
		}
		file, cur := filepath.Join(source, "file"), filepath.Join(source, "cur")
		entries := []linkFile{
			{path: file, content: "one"},
			{path: file, link: victim},
			{path: filepath.Join(cur, "sub", "a.txt"), content: "two"},
			{path: cur, link: outside},
		}
		if linkFirst {
			slices.Reverse(entries)
		}
		res := recoverLinks(t, attested, targets, nil, entries...)
		want := 2
		if !mapped {
			want = 3
		}
		if res.Status != "completed" || res.FilesRestored != want || res.FailedFiles != 0 || res.Error != "" {
			t.Fatalf("result = %+v", res)
		}
		wantFile(t, filepath.Join(root, "file"), "one")
		wantFile(t, filepath.Join(root, "cur", "sub", "a.txt"), "two")
		wantFile(t, victim, "untouched")
		if !mapped {
			wantLinkTo(t, filepath.Join(root, "cur"), outside)
			if notes := linkNotes(res); !strings.Contains(notes, file) || strings.Contains(notes, cur) {
				t.Fatalf("notes = %q", notes)
			}
			return
		}
		if left, err := os.ReadDir(outside); err != nil || len(left) != 1 {
			t.Fatalf("something was written through the link: %v %v", left, err)
		}
		if info, err := os.Lstat(filepath.Join(root, "cur")); err != nil || !info.IsDir() {
			t.Fatalf("folder = %v %v, want a real folder", info, err)
		}
		if notes := linkNotes(res); !strings.Contains(notes, file) || !strings.Contains(notes, cur) {
			t.Fatalf("notes = %q", notes)
		}
	})
}

// Links that already stand at the destination and lead elsewhere, as an
// interrupted recovery can leave them, are never written through. In place
// the link comes back as recorded before its content.
func TestRecoveryLinks_NeverWritesThroughAnExistingLink(t *testing.T) {
	forEachRecovery(t, func(t *testing.T, attested, mapped, linkFirst bool) {
		source, outside := filepath.Join(t.TempDir(), "data"), t.TempDir()
		victim := filepath.Join(outside, "victim.txt")
		if err := os.WriteFile(victim, []byte("untouched"), 0o600); err != nil {
			t.Fatal(err)
		}
		root, targets := source, map[string]string(nil)
		if mapped {
			root = filepath.Join(t.TempDir(), "restored")
			targets = map[string]string{source: root}
		}
		symlinkOrSkip(t, victim, filepath.Join(root, "file"))
		symlinkOrSkip(t, outside, filepath.Join(root, "cur"))
		symlinkOrSkip(t, victim, filepath.Join(outside, "inner"))
		file, cur := filepath.Join(source, "file"), filepath.Join(source, "cur")
		entries := []linkFile{
			{path: file, content: "one"},
			{path: file, link: "elsewhere.txt"},
			{path: filepath.Join(cur, "victim.txt"), content: "two"},
			{path: filepath.Join(cur, "inner"), link: "x"}, // would replace outside/inner
			{path: cur, link: "v1"},
			{path: filepath.Join(source, "z.txt"), content: "z"},
		}
		if linkFirst {
			slices.Reverse(entries)
		}
		res := recoverLinks(t, attested, targets, nil, entries...)
		if want := map[bool]string{true: "partial", false: "completed"}[mapped]; res.Status != want {
			t.Fatalf("result = %+v, want %s", res, want)
		}
		if !mapped {
			wantLinkTo(t, filepath.Join(root, "cur"), "v1")
			wantLinkTo(t, filepath.Join(root, "v1", "inner"), "x")
			wantFile(t, filepath.Join(root, "v1", "victim.txt"), "two")
		}
		wantFile(t, filepath.Join(root, "z.txt"), "z")
		wantFile(t, victim, "untouched")
		if got, err := os.Readlink(filepath.Join(outside, "inner")); err != nil || got != victim {
			t.Fatalf("a link outside was replaced through the link: %q %v", got, err)
		}
		if left, err := os.ReadDir(outside); err != nil || len(left) != 2 {
			t.Fatalf("something was written through the link: %v %v", left, err)
		}
	})
}

// A reinstalled system has `/lib -> usr/lib` too, and the content belongs
// behind it.
func TestRecoveryLinks_InPlaceTheRecordedLinkIsFollowed(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sys")
	if err := os.MkdirAll(filepath.Join(root, "usr", "lib"), 0o755); err != nil {
		t.Fatal(err)
	}
	lib := filepath.Join(root, "lib")
	symlinkOrSkip(t, filepath.Join(root, "usr", "lib"), lib) // absolute here, relative in the backup
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: filepath.Join(lib, "modules", "a.ko"), content: "a"},
		linkFile{path: lib, link: filepath.Join("usr", "lib")})
	if res.Status != "completed" || res.FilesRestored != 2 {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, filepath.Join(root, "usr", "lib", "modules", "a.ko"), "a")
	if _, err := os.Readlink(lib); err != nil {
		t.Fatalf("the machine's own link is gone: %v", err)
	}
}

// Mappings decide where entries meet. Content that a mapping takes away
// from the link does not displace it.
func TestRecoveryLinks_ContentMappedElsewhereKeepsTheLink(t *testing.T) {
	source, other := filepath.Join(t.TempDir(), "data"), filepath.Join(t.TempDir(), "other")
	probe := filepath.Join(t.TempDir(), "probe")
	symlinkOrSkip(t, "x", probe)
	cur := filepath.Join(source, "cur")
	res := recoverLinks(t, false, map[string]string{filepath.Join(cur, "sub"): other}, nil,
		linkFile{path: cur, link: "v1"},
		linkFile{path: filepath.Join(cur, "sub", "a.txt"), content: "a"})
	if res.Status != "completed" || res.FilesRestored != 2 || linkNotes(res) != "" {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, filepath.Join(other, "a.txt"), "a")
	if got, err := os.Readlink(cur); err != nil || got != "v1" {
		t.Fatalf("link = %q %v", got, err)
	}
}

// A link without content is recovered as before, also over a file the
// reinstalled system brought along.
func TestRecoveryLinks_LinkAloneIsRecovered(t *testing.T) {
	root := t.TempDir()
	conf := filepath.Join(root, "conf")
	symlinkOrSkip(t, "x", filepath.Join(root, "probe"))
	if err := os.WriteFile(conf, []byte("default"), 0o600); err != nil {
		t.Fatal(err)
	}
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: conf, link: "conf.d"}, linkFile{path: conf + "2", content: "b"})
	if res.Status != "completed" || res.FilesRestored != 2 || linkNotes(res) != "" {
		t.Fatalf("result = %+v", res)
	}
	if got, err := os.Readlink(conf); err != nil || got != "conf.d" {
		t.Fatalf("link = %q %v", got, err)
	}
}

// Empty folders and links below a link are content too.
func TestRecoveryLinks_EmptyFolderOrLinkBelowALink(t *testing.T) {
	source, root := filepath.Join(t.TempDir(), "data"), t.TempDir()
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	res := recoverLinks(t, false, map[string]string{source: root}, nil,
		linkFile{path: filepath.Join(source, "one"), link: "v1"},
		linkFile{path: filepath.Join(source, "one", "empty")},
		linkFile{path: filepath.Join(source, "two"), link: "v1"},
		linkFile{path: filepath.Join(source, "two", "inner"), link: "x"})
	if res.Status != "completed" || res.FilesRestored != 2 || res.FailedFiles != 0 {
		t.Fatalf("result = %+v", res)
	}
	if info, err := os.Lstat(filepath.Join(root, "one", "empty")); err != nil || !info.IsDir() {
		t.Fatalf("empty folder = %v %v", info, err)
	}
	if got, err := os.Readlink(filepath.Join(root, "two", "inner")); err != nil || got != "x" {
		t.Fatalf("inner link = %q %v", got, err)
	}
	if notes := linkNotes(res); !strings.HasPrefix(notes, "2 link(s) not recreated") {
		t.Fatalf("notes = %q", notes)
	}
}

// Names that differ only by case are one item where the volume says so.
func TestRecoveryLinks_CaseFollowsTheVolume(t *testing.T) {
	if recoveryNameFold == nil { // Linux: still test what the volume answers
		recoveryNameFold = strings.ToLower
		t.Cleanup(func() { recoveryNameFold = nil })
	}
	probe := t.TempDir()
	symlinkOrSkip(t, "x", filepath.Join(probe, "case"))
	_, err := os.Lstat(filepath.Join(probe, "CASE"))
	folds := err == nil

	for _, mapped := range []bool{false, true} {
		source := filepath.Join(t.TempDir(), "data")
		root, targets := source, map[string]string(nil)
		want := map[bool]int{true: 3, false: 4}[folds] // In place, Cur carries.
		if mapped {
			root = t.TempDir()
			targets = map[string]string{source: root}
			want = map[bool]int{true: 2, false: 4}[folds]
		}
		res := recoverLinks(t, false, targets, nil,
			linkFile{path: filepath.Join(source, "File"), link: "x"},
			linkFile{path: filepath.Join(source, "file"), content: "one"},
			linkFile{path: filepath.Join(source, "Cur"), link: "v1"},
			linkFile{path: filepath.Join(source, "cur", "a.txt"), content: "two"})
		if res.Status != "completed" || res.FilesRestored != want || (linkNotes(res) != "") != folds {
			t.Fatalf("volume ignores case: %v, mapped: %v, result = %+v", folds, mapped, res)
		}
		wantFile(t, filepath.Join(root, "file"), "one")
		wantFile(t, filepath.Join(root, "cur", "a.txt"), "two")
		if !mapped {
			wantLinkTo(t, filepath.Join(root, "Cur"), "v1")
			if _, err := os.Lstat(filepath.Join(root, "v1")); (err == nil) != folds {
				t.Fatalf("target of a link without content here: %v", err)
			}
		}
	}
}

// A folder recorded at the link's own path is content too. Its permissions
// are not applied through a link that leads elsewhere.
func TestRecoveryLinks_FolderAtAWrongLinkIsRefused(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	cur := filepath.Join(root, "cur")
	symlinkOrSkip(t, outside, cur)
	before, err := os.Stat(outside)
	if err != nil {
		t.Fatal(err)
	}
	manifest := &snapshotManifest{Files: []manifestFile{
		{SourcePath: cur, Kind: "symlink", LinkTarget: "v1"},
		{SourcePath: cur, Kind: "dir", ModeBits: 0o500},
	}}
	_, _, warnings, failed, _ := restoreFilesPlanned(context.Background(), manifest, RecoveryConfig{}, &destRecorder{})
	if failed != 1 || !strings.Contains(strings.Join(warnings, "\n"), "refusing to write") {
		t.Fatalf("failed = %d, warnings = %q", failed, warnings)
	}
	if after, err := os.Stat(outside); err != nil || after.Mode() != before.Mode() {
		t.Fatalf("mode of the folder outside = %v %v, want %v", after, err, before.Mode())
	}
}

// A mapped destination has no link of its own: one that stands there is not
// followed, even when it leads where the recorded link led.
func TestRecoveryLinks_MappedDestinationFollowsNoLink(t *testing.T) {
	source, dst, outside := filepath.Join(t.TempDir(), "data"), t.TempDir(), t.TempDir()
	symlinkOrSkip(t, outside, filepath.Join(dst, "renamed"))
	cur := filepath.Join(source, "cur")
	content := filepath.Join(cur, "a.txt")
	res := recoverLinks(t, false, map[string]string{cur: filepath.Join(dst, "renamed"), content: filepath.Join(dst, "renamed", "a.txt")}, nil,
		linkFile{path: cur, link: outside}, linkFile{path: content, content: "a"})
	if res.FailedFiles != 1 || res.FilesRestored != 0 {
		t.Fatalf("result = %+v", res)
	}
	if left, err := os.ReadDir(outside); err != nil || len(left) != 0 {
		t.Fatalf("something was written through the link: %v %v", left, err)
	}
}

// Comparing two spellings creates no folder behind a link above them.
func TestRecoveryLinks_ComparingCreatesNothingOutside(t *testing.T) {
	if recoveryNameFold == nil {
		recoveryNameFold = strings.ToLower
		t.Cleanup(func() { recoveryNameFold = nil })
	}
	source, dst, outside := filepath.Join(t.TempDir(), "data"), t.TempDir(), t.TempDir()
	symlinkOrSkip(t, outside, filepath.Join(dst, "a"))
	res := recoverLinks(t, false, map[string]string{source: dst}, nil,
		linkFile{path: filepath.Join(source, "a", "Cur"), link: "v1"},
		linkFile{path: filepath.Join(source, "a", "cur", "x"), content: "x"})
	if res.FilesRestored != 0 || res.FailedFiles != 2 {
		t.Fatalf("result = %+v", res)
	}
	if left, err := os.ReadDir(outside); err != nil || len(left) != 0 {
		t.Fatalf("something was created through the link: %v %v", left, err)
	}
}

// The same where only the folder above is spelled in another way.
func TestRecoveryLinks_ComparingFollowsNoOtherSpelling(t *testing.T) {
	if recoveryNameFold == nil {
		recoveryNameFold = strings.ToLower
		t.Cleanup(func() { recoveryNameFold = nil })
	}
	source, dst, outside := filepath.Join(t.TempDir(), "data"), t.TempDir(), t.TempDir()
	symlinkOrSkip(t, outside, filepath.Join(dst, "A"))
	recoverLinks(t, false, map[string]string{source: dst}, nil,
		linkFile{path: filepath.Join(source, "a", "Cur"), link: "v1"},
		linkFile{path: filepath.Join(source, "A", "cur", "x"), content: "x"})
	if left, err := os.ReadDir(outside); err != nil || len(left) != 0 {
		t.Fatalf("something was created through the link: %v %v", left, err)
	}
}

// The notes are not cut with the warnings about failed files.
func TestRecoveryLinks_NotesSurviveTheWarningLimit(t *testing.T) {
	source, dst := filepath.Join(t.TempDir(), "data"), t.TempDir()
	var entries []linkFile
	for i := range maxRecoveryWarnings + 20 {
		name := fmt.Sprintf("full%03d", i)
		if err := os.MkdirAll(filepath.Join(dst, name), 0o755); err != nil {
			t.Fatal(err)
		}
		entries = append(entries, linkFile{path: filepath.Join(source, name), content: "x"})
	}
	file, cur := filepath.Join(source, "file"), filepath.Join(source, "cur")
	res := recoverLinks(t, false, map[string]string{source: dst}, nil, append(entries,
		linkFile{path: file, content: "x"}, linkFile{path: file, link: "v1"},
		linkFile{path: filepath.Join(cur, "a"), content: "x"}, linkFile{path: cur, link: "v1"})...)
	if res.FailedFiles != len(entries) || res.FilesRestored != 2 {
		t.Fatalf("result = %+v", res)
	}
	notes := linkNotes(res)
	if !strings.Contains(notes, "not the link: "+file) || !strings.Contains(notes, "under that name: "+cur) {
		t.Fatalf("notes = %q", notes)
	}
}

// A link and the content below it belong together whatever their mapping
// and, for Windows paths, whatever their spelling.
func TestPlaceEntry_Groups(t *testing.T) {
	for _, tc := range []struct {
		link, linkDest, content, contentDest string
		same                                 bool
	}{
		{"/a/cur", "/a/cur", "/a/cur/x/y", "/a/cur/x/y", true},
		{"/a/cur", "/r/cur", "/a/cur/x", "/r/cur/x", true},
		{"/a/cur", "/r/other", "/a/cur/x", "/r/other/x", true},
		{"/a/cur", "/r/cur", "/b/x", "/r/cur/x", false},
		{`C:\Src\Cur`, `D:\restore\src\Cur`, `c:\src\cur\a`, `D:\restore\src\cur\a`, true},
		{`C:\Src\Cur`, "/mnt/src/Cur", `c:\src\cur\a`, "/mnt/src/cur/a", true},
	} {
		link, okLink := placeEntry(tc.link, tc.linkDest, linkcontent.Link)
		content, okContent := placeEntry(tc.content, tc.contentDest, linkcontent.File)
		if !okLink || !okContent || (link.Group == content.Group) != tc.same {
			t.Errorf("%+v: groups %q and %q", tc, link.Group, content.Group)
		}
	}
}

// A link on the machine that the backup knows nothing about gives way to the
// file from the backup, with a warning. The place it led to stays as it is.
func TestRecoveryLinks_UnknownLinkIsReplacedWithAWarning(t *testing.T) {
	for _, attested := range []bool{false, true} {
		dir := t.TempDir()
		conf, victim := filepath.Join(dir, "app.conf"), filepath.Join(dir, "victim")
		if err := os.WriteFile(victim, []byte("untouched"), 0o600); err != nil {
			t.Fatal(err)
		}
		symlinkOrSkip(t, victim, conf)
		res := recoverLinks(t, attested, nil, nil, linkFile{path: conf, content: "one"}, linkFile{path: conf + "2", content: "b"})
		if res.Status != "completed" || strings.Count(strings.Join(res.Warnings, "\n"), "was a link. It is now the file") != 1 {
			t.Fatalf("attested %v: result = %+v", attested, res)
		}
		wantFile(t, conf, "one")
		wantFile(t, victim, "untouched")
	}
}

// Links to be left out are never counted as files not attempted, also when
// the recovery stops before their turn.
func TestRecoveryLinks_CountsAfterAStop(t *testing.T) {
	root := t.TempDir()
	missing := filepath.Join(root, "missing")
	manifest := contentManifest(missing, filepath.Join(root, "b"), filepath.Join(root, "cur"))
	for i := range maxConsecutiveDownloadFailures {
		manifest.Files = append(manifest.Files, contentManifest(fmt.Sprintf("%s-%d", missing, i)).Files...)
	}
	manifest.Files = append(manifest.Files, manifestFile{SourcePath: filepath.Join(root, "cur"), Kind: "symlink", LinkTarget: "v1"})
	links, err := planLinks(manifest, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	provider := privateTestLocalProvider(t, t.TempDir()) // holds no object
	_, _, _, _, err = restoreFiles(context.Background(), manifest, nil, links, RecoveryConfig{}, provider)
	if want := fmt.Sprintf("(0 of %d files restored)", len(manifest.Files)-1); err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("err = %v, want %s", err, want)
	}
}

// Junctions follow the same rule: one with content below its destination is
// not attempted where a mapping places it, the others are created.
func TestRecoveryLinks_JunctionWithContentIsLeftOut(t *testing.T) {
	calls := stubJunctionInstall(t, nil)
	stubReparseWalk(t, nil)
	j := []manifestJunction{
		{SourcePath: `C:\Data\cur`, Target: `C:\Data\v1`},
		{SourcePath: `C:\Data\plain`, Target: `C:\Data\v1`},
		{SourcePath: `C:\Data\outer`, Target: `C:\Data\v1`},
		{SourcePath: `C:\Data\outer\refused`, Target: `\\?\Volume{1}\`},
	}
	files := []manifestFile{winFile(`C:\Data\cur\a.txt`)}
	plan := winPlan(t, files, j, map[string]string{`C:\Data`: `D:\R`})
	jp := planJunctions(j, plan, "windows")
	links, err := planLinks(&snapshotManifest{Files: files, Junctions: j}, plan, jp)
	if err != nil {
		t.Fatal(err)
	}
	jp.links = links
	out := jp.install(context.Background())
	if out.restored != 2 || out.failed != 1 || len(*calls) != 2 || (*calls)[0].relative != `R\plain` || (*calls)[1].relative != `R\outer` {
		t.Fatalf("outcome = %+v, calls = %+v", out, *calls)
	}
	if notes := links.notes(); len(notes) != 1 || !strings.Contains(notes[0], `C:\Data\cur`) {
		t.Fatalf("notes = %q", notes)
	}
}
