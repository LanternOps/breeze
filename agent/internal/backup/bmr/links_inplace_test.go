package bmr

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// What stands at the path of a recorded link before a recovery in place.
var machineStates = map[string]func(t *testing.T, link, target, elsewhere string){
	"nothing":       func(*testing.T, string, string, string) {},
	"the same link": func(t *testing.T, link, target, _ string) { folderLinkOrSkip(t, target, link) },
	// On Windows a link to a file, because the target can be missing here.
	"the same link of another kind": func(t *testing.T, link, target, _ string) { symlinkOrSkip(t, target, link) },
	"another link":                  func(t *testing.T, link, _, elsewhere string) { symlinkOrSkip(t, elsewhere, link) },
	"a dead link":                   func(t *testing.T, link, _, _ string) { symlinkOrSkip(t, "nowhere", link) },
	"a loop":                        func(t *testing.T, link, _, _ string) { symlinkOrSkip(t, filepath.Base(link), link) },
	"an empty folder": func(t *testing.T, link, _, _ string) {
		if err := os.MkdirAll(link, 0o755); err != nil {
			t.Fatal(err)
		}
	},
	"a file": func(t *testing.T, link, _, _ string) {
		if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(link, []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}
	},
}

func folderLinkOrSkip(t *testing.T, target, name string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := symlinkFolderFn(target, name); err != nil {
		t.Skipf("symlink: %v", err)
	}
}

// wantOpenFolder checks that the link at name opens the folder it leads to.
func wantOpenFolder(t *testing.T, name string) {
	t.Helper()
	if info, err := statFn(name); err != nil || !info.IsDir() {
		t.Fatalf("%s does not open its folder: %v %v", name, info, err)
	}
}

func forEachState(t *testing.T, test func(t *testing.T, prepare func(t *testing.T, link, target, elsewhere string), attested, reversed bool)) {
	for name, prepare := range machineStates {
		for _, attested := range []bool{false, true} {
			for _, reversed := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s attested=%v reversed=%v", name, attested, reversed), func(t *testing.T) {
					test(t, prepare, attested, reversed)
				})
			}
		}
	}
}

func wantLinkTo(t *testing.T, name, target string) {
	t.Helper()
	if got, err := os.Readlink(name); err != nil || got != target {
		t.Fatalf("link %s = %q %v, want %q", name, got, err, target)
	}
}

// In place, content below a recorded link goes back to where it came from:
// behind the link. What stood at the link's path makes no difference.
func TestRecoveryLinks_InPlaceTheLinkComesBackAndCarriesItsContent(t *testing.T) {
	forEachState(t, func(t *testing.T, prepare func(*testing.T, string, string, string), attested, reversed bool) {
		root, elsewhere := filepath.Join(t.TempDir(), "sys"), t.TempDir()
		mysql, data := filepath.Join(root, "var", "lib", "mysql"), filepath.Join(root, "data", "mysql")
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		prepare(t, mysql, data, elsewhere)
		entries := []linkFile{
			{path: mysql, link: data},
			{path: filepath.Join(data, "ibdata1"), content: "ib"},
			{path: filepath.Join(data, "db", "t1"), content: "t1"},
			{path: filepath.Join(mysql, "db", "t1"), content: "t1"},
			{path: filepath.Join(mysql, "db", "empty")},
			{path: filepath.Join(root, "z"), content: "z"},
		}
		if reversed {
			slices.Reverse(entries)
		}
		res := recoverLinks(t, attested, nil, nil, entries...)
		if res.Status != "completed" || res.FilesRestored != len(entries) || res.FailedFiles != 0 || linkNotes(res) != "" {
			t.Fatalf("result = %+v", res)
		}
		wantLinkTo(t, mysql, data)
		wantFile(t, filepath.Join(mysql, "ibdata1"), "ib")
		wantFile(t, filepath.Join(data, "db", "t1"), "t1")
		if info, err := os.Lstat(filepath.Join(data, "db", "empty")); err != nil || !info.IsDir() {
			t.Fatalf("empty folder behind the link = %v %v", info, err)
		}
		if left, err := os.ReadDir(elsewhere); err != nil || len(left) != 0 {
			t.Fatalf("something was written through the machine's link: %v %v", left, err)
		}
	})
}

// A target that the backup does not hold is created, also at the end of a
// chain of links and with links below links.
func TestRecoveryLinks_InPlaceChainsAndMissingTargets(t *testing.T) {
	forEachState(t, func(t *testing.T, prepare func(*testing.T, string, string, string), attested, reversed bool) {
		root, elsewhere := filepath.Join(t.TempDir(), "sys"), t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		prepare(t, at("one"), "two", elsewhere)
		entries := []linkFile{
			{path: at("one"), link: "two"},
			{path: at("two"), link: "gone"},
			{path: at("two/b"), content: "b"},
			{path: at("one/sub")},
			{path: at("one/sub/inner"), link: at("deep")},
			{path: at("one/sub/inner/c"), content: "c"},
		}
		if reversed {
			slices.Reverse(entries)
		}
		res := recoverLinks(t, attested, nil, nil, entries...)
		if res.Status != "completed" || res.FilesRestored != len(entries) || linkNotes(res) != "" {
			t.Fatalf("result = %+v", res)
		}
		wantLinkTo(t, at("one"), "two")
		wantLinkTo(t, at("two"), "gone")
		wantLinkTo(t, at("gone/sub/inner"), at("deep"))
		wantFile(t, at("gone/b"), "b")
		wantFile(t, at("deep/c"), "c")
		for _, link := range []string{"one", "two", "gone/sub/inner"} {
			wantOpenFolder(t, at(link))
		}
	})
}

// A link that stands and is right is not made anew, whether its folder is
// there or not.
func TestRecoveryLinks_ARightLinkIsNotTouched(t *testing.T) {
	for _, missing := range []bool{false, true} {
		root := filepath.Join(t.TempDir(), "sys")
		link, target := filepath.Join(root, "cur"), filepath.Join(root, "v1")
		if !missing {
			if err := os.MkdirAll(target, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		folderLinkOrSkip(t, "v1", link)
		before, err := os.Lstat(link)
		if err != nil {
			t.Fatal(err)
		}
		if !os.SameFile(before, before) { // Windows can read the identity only now.
			t.Fatal("the link has no identity")
		}
		res := recoverLinks(t, false, nil, nil, linkFile{path: link, link: "v1"}, linkFile{path: filepath.Join(link, "a"), content: "a"})
		if res.Status != "completed" {
			t.Fatalf("result = %+v", res)
		}
		wantFile(t, filepath.Join(target, "a"), "a")
		if after, err := os.Lstat(link); err != nil || !os.SameFile(before, after) {
			t.Fatalf("target missing %v: the link was made anew (%v)", missing, err)
		}
	}
}

// A link that cannot carry its content (a loop, or a file at its target)
// gives way: the content comes back in an ordinary folder, and a note says so.
func TestRecoveryLinks_InPlaceALinkThatLeadsNowhereGivesWay(t *testing.T) {
	forEachState(t, func(t *testing.T, prepare func(*testing.T, string, string, string), attested, reversed bool) {
		root, elsewhere := filepath.Join(t.TempDir(), "sys"), t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		prepare(t, at("loop"), "back", elsewhere)
		entries := []linkFile{
			{path: at("loop"), link: "back"},
			{path: at("back"), link: "loop"},
			{path: at("loop/a"), content: "a"},
			{path: at("onfile"), link: "plain"},
			{path: at("plain"), content: "p"},
			{path: at("onfile/b"), content: "b"},
		}
		if reversed {
			slices.Reverse(entries)
		}
		res := recoverLinks(t, attested, nil, nil, entries...)
		if res.Status != "completed" || res.FilesRestored != 4 || res.FailedFiles != 0 {
			t.Fatalf("result = %+v", res)
		}
		wantFile(t, at("loop/a"), "a")
		wantFile(t, at("onfile/b"), "b")
		wantFile(t, at("plain"), "p")
		if notes := linkNotes(res); !strings.HasPrefix(notes, "2 link(s)") || !strings.Contains(notes, "ordinary folder") {
			t.Fatalf("notes = %q", notes)
		}
	})
}

// On Windows a link to a folder can lead to a file. It cannot carry either.
func TestRecoveryLinks_InPlaceAFolderLinkToAFileGivesWay(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sys")
	link, plain := filepath.Join(root, "cur"), filepath.Join(root, "plain")
	folderLinkOrSkip(t, "plain", link)
	if err := os.WriteFile(plain, []byte("p"), 0o600); err != nil {
		t.Fatal(err)
	}
	res := recoverLinks(t, false, nil, nil, linkFile{path: link, link: "plain"}, linkFile{path: filepath.Join(link, "a"), content: "a"})
	if res.Status != "completed" || res.FilesRestored != 1 || !strings.Contains(linkNotes(res), "ordinary folder") {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, filepath.Join(link, "a"), "a")
	wantFile(t, plain, "p")
}

// A folder with something in it stays, and the content joins it.
func TestRecoveryLinks_InPlaceARealFolderStays(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sys")
	cur := filepath.Join(root, "cur")
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	if err := os.MkdirAll(filepath.Join(cur, "old"), 0o755); err != nil {
		t.Fatal(err)
	}
	res := recoverLinks(t, false, nil, nil, linkFile{path: cur, link: "v1"}, linkFile{path: filepath.Join(cur, "a"), content: "a"})
	if res.Status != "completed" || res.FilesRestored != 1 || !strings.Contains(linkNotes(res), "ordinary folder") {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, filepath.Join(cur, "a"), "a")
}

// The file at a link's own path takes the place of an empty folder, as the
// link would.
func TestRecoveryLinks_InPlaceTheFileReplacesAnEmptyFolder(t *testing.T) {
	for _, attested := range []bool{false, true} {
		root := t.TempDir()
		file, full := filepath.Join(root, "file"), filepath.Join(root, "full")
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		for _, dir := range []string{file, filepath.Join(full, "kept")} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		res := recoverLinks(t, attested, nil, nil,
			linkFile{path: file, content: "one"}, linkFile{path: file, link: "x"},
			linkFile{path: full, content: "two"}, linkFile{path: full, link: "x"})
		if res.Status != "partial" || res.FilesRestored != 1 || res.FailedFiles != 1 {
			t.Fatalf("result = %+v", res)
		}
		wantFile(t, file, "one")
		if _, err := os.Lstat(filepath.Join(full, "kept")); err != nil {
			t.Fatalf("a folder with content was removed: %v", err)
		}
		if notes := linkNotes(res); strings.Contains(notes, "ordinary folder") || !strings.Contains(notes, "could not be restored there: "+full) {
			t.Fatalf("notes = %q", notes)
		}
	}
}

// Files that cannot be opened here do not mean that the server is gone.
func TestRestoreFiles_LocalFailuresDoNotStopTheRecovery(t *testing.T) {
	for _, attested := range []bool{false, true} {
		root := filepath.Join(t.TempDir(), "data")
		var entries []linkFile
		for i := range maxConsecutiveDownloadFailures + 5 {
			name := filepath.Join(root, fmt.Sprintf("f%02d", i))
			if err := os.MkdirAll(name, 0o755); err != nil {
				t.Fatal(err)
			}
			entries = append(entries, linkFile{path: name, content: "x"})
		}
		res := recoverLinks(t, attested, nil, nil, append(entries, linkFile{path: filepath.Join(root, "last"), content: "last"})...)
		if res.Status != "partial" || res.FilesRestored != 1 || res.FailedFiles != len(entries) {
			t.Fatalf("result = %+v", res)
		}
	}
	// The same when the provider meets the error, and with one real failure
	// after them: only that one counts.
	root := t.TempDir()
	manifest := contentManifest()
	for i := range maxConsecutiveDownloadFailures + 5 {
		manifest.Files = append(manifest.Files, contentManifest(filepath.Join(root, fmt.Sprintf("busy%02d", i))).Files...)
	}
	manifest.Files = append(manifest.Files, contentManifest(filepath.Join(root, "gone"), filepath.Join(root, "last")).Files...)
	provider := watchedProvider{&destRecorder{}, func(local string) error {
		switch name := filepath.Base(local); {
		case strings.HasPrefix(name, "busy"):
			return fmt.Errorf("save: %w", &os.PathError{Op: "open", Path: local, Err: os.ErrPermission})
		case name == "gone":
			return errors.New("not found")
		}
		return nil
	}}
	restored, _, _, failed, err := restoreFiles(context.Background(), manifest, nil, nil, RecoveryConfig{}, provider)
	if restored != 1 || failed != maxConsecutiveDownloadFailures+6 || strings.Contains(err.Error(), "consecutive") {
		t.Fatalf("restored %d, failed %d, %v", restored, failed, err)
	}
	target := filepath.Join("d", "f")
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{fmt.Errorf("save: %w", &os.PathError{Op: "open", Path: target, Err: os.ErrPermission}), true},
		{&os.PathError{Op: "open", Path: filepath.Join("d", integrity.StagingPrefix+"1"), Err: os.ErrPermission}, true},
		{fmt.Errorf("publish: %w", &os.LinkError{Op: "rename", Old: "s", New: target, Err: os.ErrPermission}), true},
		{&os.PathError{Op: "open", Path: filepath.Join("store", "f"), Err: os.ErrNotExist}, false},
		{&os.PathError{Op: "truncate", Path: target, Err: os.ErrPermission}, true}, // in use on Windows
		{&os.PathError{Op: "truncate", Path: target, Err: diskFullError}, false},   // a full disk stops the recovery
		{&os.PathError{Op: "write", Path: target, Err: os.ErrInvalid}, false},
		{errors.New("connection refused"), false},
	} {
		if got := isLocalFailure(tc.err, target); got != tc.want {
			t.Errorf("%v: local = %v, want %v", tc.err, got, tc.want)
		}
	}
}

// Refusals and other local reasons say nothing about the server. However
// many there are in a row, the rest of the backup comes back.
func TestRecoveryLinks_RefusalsDoNotStopTheRecovery(t *testing.T) {
	source, dst, outside := filepath.Join(t.TempDir(), "data"), t.TempDir(), t.TempDir()
	symlinkOrSkip(t, outside, filepath.Join(dst, "cur"))
	entries := []linkFile{{path: filepath.Join(source, "cur"), link: "v1"}}
	for i := range maxConsecutiveDownloadFailures + 5 {
		entries = append(entries, linkFile{path: filepath.Join(source, "cur", fmt.Sprintf("f%02d", i)), content: "x"})
	}
	entries = append(entries, linkFile{path: filepath.Join(source, "last"), content: "last"})
	res := recoverLinks(t, false, map[string]string{source: dst}, nil, entries...)
	if res.Status != "partial" || res.FilesRestored != 1 || res.FailedFiles != maxConsecutiveDownloadFailures+5 || strings.Contains(res.Error, "consecutive") {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, filepath.Join(dst, "last"), "last")
	notes := linkNotes(res)
	if strings.Contains(notes, "ordinary folder") || !strings.Contains(notes, filepath.Join(source, "cur")) {
		t.Fatalf("notes = %q, want the link named and no folder claimed", notes)
	}
}

type watchedProvider struct {
	providers.BackupProvider
	during func(local string) error
}

func (p watchedProvider) Download(remote, local string) error {
	if err := p.during(local); err != nil {
		return err
	}
	return p.BackupProvider.Download(remote, local)
}

// The machine keeps the link until the file from the backup is complete.
func TestRecoveryLinks_LinkStaysUntilTheFileIsThere(t *testing.T) {
	dir := t.TempDir()
	conf, stub := filepath.Join(dir, "resolv.conf"), filepath.Join(dir, "stub")
	if err := os.WriteFile(stub, []byte("stub"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, stub, conf)
	leftover := filepath.Join(dir, integrity.StagingPrefix+"0123456789abcdef01234567")
	if err := os.WriteFile(leftover, []byte("stopped"), 0o600); err != nil {
		t.Fatal(err)
	}
	fx := newRecoveryFixture(t, "snap-window", []fixtureFile{{source: conf, content: []byte("own"), mode: 0o640}})
	asked := 0
	provider := watchedProvider{fx.provider, func(local string) error {
		if filepath.Dir(local) == dir {
			asked++
			if data, err := os.ReadFile(conf); err != nil || string(data) != "stub" {
				t.Errorf("during the download %s = %q %v", conf, data, err)
			}
		}
		return nil
	}}
	manifest := &snapshotManifest{Files: []manifestFile{{SourcePath: conf, BackupPath: fx.backupPaths[conf], Size: 3, Mode: 0o640}}}
	restored, _, warnings, failed, err := restoreFiles(context.Background(), manifest, nil, nil, RecoveryConfig{}, provider)
	if err != nil || restored != 1 || failed != 0 || asked != 1 {
		t.Fatalf("restored %d, failed %d, asked %d, %v %q", restored, failed, asked, err, warnings)
	}
	wantFile(t, conf, "own")
	wantFile(t, stub, "stub")
	if info, err := os.Lstat(conf); err != nil || os.PathSeparator == '/' && info.Mode().Perm() != 0o640 {
		t.Fatalf("mode = %v %v", info, err)
	}
	if left, err := os.ReadDir(dir); err != nil || len(left) != 2 {
		t.Fatalf("left behind: %v %v", left, err)
	}
}

// A download that fails leaves the machine's link as it was.
func TestRecoveryLinks_FailedDownloadLeavesTheLink(t *testing.T) {
	dir := t.TempDir()
	name := filepath.Join(dir, "file")
	symlinkOrSkip(t, "elsewhere", name)
	provider := privateTestLocalProvider(t, t.TempDir()) // holds no object
	_, _, _, failed, _ := restoreFiles(context.Background(), contentManifest(name), nil, nil, RecoveryConfig{}, provider)
	if failed != 1 {
		t.Fatalf("failed = %d", failed)
	}
	wantLinkTo(t, name, "elsewhere")
	if left, err := os.ReadDir(dir); err != nil || len(left) != 1 {
		t.Fatalf("left behind: %v %v", left, err)
	}
}

// A link to a folder is replaced by a file too.
func TestRecoveryLinks_LinkToAFolderIsReplacedByTheFile(t *testing.T) {
	for _, attested := range []bool{false, true} {
		dir := t.TempDir()
		conf, folder := filepath.Join(dir, "conf"), t.TempDir()
		symlinkOrSkip(t, folder, conf)
		res := recoverLinks(t, attested, nil, nil, linkFile{path: conf, content: "one"})
		if res.Status != "completed" {
			t.Fatalf("attested %v: %+v", attested, res)
		}
		wantFile(t, conf, "one")
		if left, err := os.ReadDir(folder); err != nil || len(left) != 0 {
			t.Fatalf("written into the folder: %v %v", left, err)
		}
	}
}

// Two spellings of one drive name the same link.
func TestRecoveryLinks_KeyIgnoresTheNamespacePrefix(t *testing.T) {
	r := &recoveryLinks{fold: strings.ToUpper}
	if a, b := r.key(`\\?\C:\Data\Cur`), r.key(`c:\data\cur`); a != b {
		t.Fatalf("keys %q and %q", a, b)
	}
}
