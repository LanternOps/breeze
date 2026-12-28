package bmr

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// unreachable returns a path whose folder is missing and cannot be created:
// a file stands where the volume belongs. Unlike a folder without write
// permission it stops an administrator too.
func unreachable(t *testing.T) (folder string, comesBack func()) {
	t.Helper()
	mnt := filepath.Join(t.TempDir(), "mnt")
	if err := os.WriteFile(mnt, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(mnt, "D", "data"), func() {
		if err := os.Remove(mnt); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(mnt, "D", "data"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(mnt, "D", "data", "db"), []byte("db of the machine"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// The volume behind a link is away. The link stays, whatever stood there
// before, and its content fails. When the volume is back, the machine finds
// its data behind the link, and another recovery completes.
func TestRecoveryLinks_InPlaceTheLinkStaysWhenItsVolumeIsAway(t *testing.T) {
	forEachState(t, func(t *testing.T, prepare func(*testing.T, string, string, string), attested, reversed bool) {
		root, elsewhere := filepath.Join(t.TempDir(), "sys"), t.TempDir()
		data, comesBack := unreachable(t)
		link := filepath.Join(root, "app", "data")
		prepare(t, link, data, elsewhere)
		entries := []linkFile{
			{path: link, link: data},
			{path: filepath.Join(link, "conf", "a"), content: "a"},
			{path: filepath.Join(root, "app", "bin"), content: "bin"},
		}
		if reversed {
			entries[0], entries[1] = entries[1], entries[0]
		}
		var junctions []backup.SnapshotJunction
		if os.PathSeparator == '\\' {
			junctions = []backup.SnapshotJunction{} // A snapshot of Windows records no owner.
		}
		leads, _ := os.Readlink(link)
		res := recoverLinks(t, attested, nil, junctions, entries...)
		if junctions != nil && leads != data { // Only a link that stands carries then.
			if res.Status != "completed" || res.FilesRestored != 2 || !strings.Contains(linkNotes(res), link) {
				t.Fatalf("result = %+v", res)
			}
			wantFile(t, filepath.Join(link, "conf", "a"), "a")
			return
		}
		if res.Status != "partial" || res.FilesRestored != 2 || res.FailedFiles != 1 || linkNotes(res) != "" {
			t.Fatalf("result = %+v", res)
		}
		if !strings.Contains(strings.Join(res.Warnings, "\n"), filepath.Join(link, "conf")) {
			t.Fatalf("warnings = %q do not name the content", res.Warnings)
		}
		wantLinkTo(t, link, data)
		if left, err := os.ReadDir(elsewhere); err != nil || len(left) != 0 {
			t.Fatalf("written elsewhere: %v %v", left, err)
		}
		comesBack()
		wantFile(t, filepath.Join(link, "db"), "db of the machine")
		if !strings.Contains(t.Name(), "another_kind") { // One that stood there was not touched.
			wantOpenFolder(t, link)
		}
		if res = recoverLinks(t, attested, nil, junctions, entries...); res.Status != "completed" || res.FilesRestored != 3 {
			t.Fatalf("second run = %+v", res)
		}
		wantFile(t, filepath.Join(data, "conf", "a"), "a")
		wantOpenFolder(t, link)
	})
}

// raiseOne puts a single link with content below it in place.
func raiseOne(t *testing.T, l recordedLink) *carrier {
	t.Helper()
	e, ok := placeEntry(l.dest, l.dest, linkcontent.Link)
	below, okBelow := placeEntry(filepath.Join(l.dest, "conf", "a"), filepath.Join(l.dest, "conf", "a"), linkcontent.File)
	if !ok || !okBelow {
		t.Fatal("cannot place the entries")
	}
	found, err := linkcontent.Find(func(linksOnly bool, visit func(linkcontent.Entry) error) error {
		if err := visit(e); err != nil || linksOnly {
			return err
		}
		return visit(below)
	}, linkcontent.MapIndex{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	l.Entry, l.orig = e, l.dest
	c := &carrier{recordedLink: l, spelling: filepath.Clean(l.dest)}
	r := &recoveryLinks{found: found, standing: map[string]string{}, carriers: map[string]*carrier{}}
	r.carriers[r.key(l.dest)] = c
	r.standing[r.key(l.dest)] = linkDestination(l.dest, l.target)
	r.each = func(visit func(recordedLink) error) error { return visit(l) }
	if err := r.findMakers(nil); err != nil {
		t.Fatal(err)
	}
	r.makers = nil // The system's.
	r.raise(0)
	return c
}

// The installer of junctions refuses every parent that is itself a link or a
// mounted volume. A junction that already stands there is not touched.
func TestRecoveryLinks_AStandingJunctionBelowALinkStays(t *testing.T) {
	disk, top := t.TempDir(), t.TempDir()
	v1 := filepath.Join(disk, "app", "v1")
	if err := os.MkdirAll(filepath.Join(v1, "conf"), 0o755); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, v1, filepath.Join(disk, "app", "cur"))
	symlinkOrSkip(t, disk, filepath.Join(top, "A"))
	orig := installJunctionFn
	installJunctionFn = func(string, string, string, uint32) ([]error, error) {
		return nil, errors.New("open target parent: a reparse point")
	}
	t.Cleanup(func() { installJunctionFn = orig })
	dest := filepath.Join(top, "A", "app", "cur")
	c := raiseOne(t, recordedLink{dest: dest, target: v1})
	if c.state != carries {
		t.Fatal("the junction gave way")
	}
	wantLinkTo(t, dest, v1)
}

// A link whose name Windows would not take literally is refused before
// anything at its path changes, like every other entry with such a name.
func TestRecoveryLinks_ARefusedNameChangesNothing(t *testing.T) {
	root := t.TempDir()
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	if os.PathSeparator == '\\' {
		t.Skip("Windows itself cannot hold the name")
	}
	target, name := filepath.Join(root, "d"), filepath.Join(root, "foo.")
	if err := os.WriteFile(name, []byte("file of the machine"), 0o600); err != nil {
		t.Fatal(err)
	}
	withRecoverHost(t, "windows")
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: filepath.Join(target, "x"), content: "x"},
		linkFile{path: name, link: target},
		linkFile{path: filepath.Join(name, "x"), content: "x"},
		// The folder of this one may not be created under such a name.
		linkFile{path: filepath.Join(root, "ok"), link: filepath.Join(root, "bar.")},
		linkFile{path: filepath.Join(root, "ok", "y"), content: "y"})
	if res.Status != "partial" || res.FilesRestored != 2 || res.FailedFiles != 3 || linkNotes(res) != "" {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, name, "file of the machine")
	if _, err := os.Lstat(filepath.Join(root, "bar.")); !os.IsNotExist(err) {
		t.Fatalf("bar. was created: %v", err)
	}
}

// One link leads to a place below another recorded link that is not there
// yet. No folder is created where that link belongs: it comes first.
func TestRecoveryLinks_InPlaceTheTargetLiesBelowALaterLink(t *testing.T) {
	forEachState(t, func(t *testing.T, prepare func(*testing.T, string, string, string), attested, reversed bool) {
		top := t.TempDir()
		root, disk := filepath.Join(top, "sys"), filepath.Join(top, "disk")
		for _, dir := range []string{root, filepath.Join(disk, "r", "sub"), filepath.Join(disk, "p", "x")} {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(disk, "r", "sub", "g"), []byte("g"), 0o600); err != nil {
			t.Fatal(err)
		}
		later, elsewhere := filepath.Join(disk, "p", "x", "B"), t.TempDir()
		prepare(t, later, filepath.Join(disk, "r"), elsewhere)
		entries := []linkFile{
			{path: filepath.Join(root, "A"), link: filepath.Join(root, "P", "x", "B", "sub")},
			{path: filepath.Join(root, "A", "f"), content: "f"},
			// The same place, named without the link P.
			{path: filepath.Join(root, "C"), link: filepath.Join(later, "new", "deep")},
			{path: filepath.Join(root, "C", "c"), content: "c"},
			{path: filepath.Join(root, "P"), link: filepath.Join(disk, "p")},
			{path: filepath.Join(root, "P", "x")},
			{path: filepath.Join(root, "P", "x", "h"), content: "h"},
			{path: filepath.Join(root, "P", "x", "B"), link: filepath.Join(disk, "r")},
		}
		if reversed {
			for i, j := 0, len(entries)-1; i < j; i, j = i+1, j-1 {
				entries[i], entries[j] = entries[j], entries[i]
			}
		}
		res := recoverLinks(t, attested, nil, nil, entries...)
		if res.Status != "completed" || res.FilesRestored != len(entries) || linkNotes(res) != "" {
			t.Fatalf("result = %+v", res)
		}
		wantLinkTo(t, later, filepath.Join(disk, "r"))
		wantFile(t, filepath.Join(disk, "r", "sub", "f"), "f")
		wantFile(t, filepath.Join(disk, "r", "sub", "g"), "g")
		wantFile(t, filepath.Join(disk, "r", "new", "deep", "c"), "c")
		if left, err := os.ReadDir(elsewhere); err != nil || len(left) != 0 {
			t.Fatalf("written elsewhere: %v %v", left, err)
		}
	})
}

// A recorded junction does not carry, so nothing is changed where another one
// stands, not even for a link that passes through its place.
func TestRecoveryLinks_AnotherJunctionOnTheWayStays(t *testing.T) {
	root := t.TempDir()
	moved, dest := filepath.Join(root, "moved"), filepath.Join(root, "J")
	if err := os.Mkdir(moved, 0o755); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, moved, dest)
	e, ok := placeEntry(dest, dest, linkcontent.Link)
	found, err := linkcontent.Find(func(_ bool, visit func(linkcontent.Entry) error) error { return visit(e) }, linkcontent.MapIndex{}, nil)
	if !ok || err != nil {
		t.Fatal(ok, err)
	}
	r := &recoveryLinks{found: found, standing: map[string]string{}, carriers: map[string]*carrier{}}
	r.each = func(visit func(recordedLink) error) error {
		return visit(recordedLink{Entry: e, orig: dest, dest: dest, target: filepath.Join(root, "old")})
	}
	if err := r.findMakers(nil); err != nil {
		t.Fatal(err)
	}
	if err := r.putLinkAt(r.realPath(dest)); !errors.Is(err, errUsersLink) {
		t.Fatal(err)
	}
	wantLinkTo(t, dest, moved)
}

// The target of a link can name a folder with a short name (`PROGRA~1`), the
// backup with the long one. A link that belongs there is found all the same.
func TestRecoveryLinks_ShortNamesOnTheWay(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	folder := filepath.Join(root, "Program Files")
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, "x", filepath.Join(root, "probe"))
	short := filepath.Join(root, "PROGRA~1")
	orig := longNames
	longNames = func(path string) string { return strings.Replace(path, "PROGRA~1", "Program Files", 1) }
	t.Cleanup(func() { longNames = orig })
	dest := filepath.Join(folder, "cur")
	e, ok := placeEntry(dest, dest, linkcontent.Link)
	found, err := linkcontent.Find(func(_ bool, visit func(linkcontent.Entry) error) error { return visit(e) }, linkcontent.MapIndex{}, nil)
	if !ok || err != nil {
		t.Fatal(err)
	}
	r := &recoveryLinks{found: found, standing: map[string]string{}, carriers: map[string]*carrier{}}
	r.each = func(visit func(recordedLink) error) error {
		return visit(recordedLink{Entry: e, orig: dest, dest: dest, target: "v1", file: &manifestFile{SourcePath: dest, Kind: "symlink", LinkTarget: "v1"}})
	}
	if err := r.findMakers(nil); err != nil {
		t.Fatal(err)
	}
	r.makers = nil // The system's.
	if err := r.putLinkAt(filepath.Join(short, "cur")); err != nil {
		t.Fatal(err)
	}
	wantLinkTo(t, dest, "v1")
}

// Two spellings of one folder are one folder: the content passes.
func TestRecoveryLinks_ContentPassesWhenTheLinkLeadsToTheSameFolder(t *testing.T) {
	root := t.TempDir()
	v1, other := filepath.Join(root, "v1"), filepath.Join(root, "other")
	for _, dir := range []string{v1, other} {
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cur, alias := filepath.Join(root, "cur"), filepath.Join(root, "alias")
	symlinkOrSkip(t, v1, alias)
	symlinkOrSkip(t, alias, cur)
	r := &recoveryLinks{standing: map[string]string{}}
	r.standing[r.key(cur)] = v1
	if link, wrong := r.wrongLink(filepath.Join(cur, "a"), "", false); wrong {
		t.Fatalf("%s leads to the recorded folder, but was refused", link)
	}
	if _, wrong := r.wrongLink(filepath.Join(cur, "a"), "", true); !wrong {
		t.Fatal("a mapped destination has no link of its own")
	}
	r.standing[r.key(cur)] = other
	if _, wrong := r.wrongLink(filepath.Join(cur, "a"), "", false); !wrong {
		t.Fatal("a link to another folder was followed")
	}
}

// A path is followed name by name, so a mounted volume or a junction above a
// relative link does not matter (S4 needs Windows to fail otherwise).
func TestFollow(t *testing.T) {
	top, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	at := func(p string) string { return filepath.Join(top, filepath.FromSlash(p)) }
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	if err := os.MkdirAll(at("real/in"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(at("file"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, target := range map[string]string{
		"a": "real", "real/up": filepath.Join("..", "gone"), "real/in/abs": at("a/in"), "loop": "back", "back": "loop",
	} {
		symlinkOrSkip(t, filepath.FromSlash(target), at(name))
	}
	for path, want := range map[string]string{
		"real/in":       "real/in",
		"a/in":          "real/in",
		"a/up":          "gone",
		"a/up/x/y":      "gone/x/y",
		"a/in/abs/new":  "real/in/new",
		"missing/x":     "missing/x",
		"a/in/../in/.":  "real/in",
		"loop":          "loop",
		"loop/x":        "loop",
		"file/x":        "file",
		"real/in/abs/z": "real/in/z",
	} {
		place, err := follow(top+string(filepath.Separator)+filepath.FromSlash(path), nil)
		switch path {
		case "loop", "loop/x":
			if !errors.Is(err, errLinkLoop) {
				t.Errorf("%s: %v, want a loop", path, err)
			}
		case "file/x":
			if err == nil {
				t.Errorf("%s: no error", path)
			}
		default:
			if err != nil || place != at(want) {
				t.Errorf("%s = %s %v, want %s", path, place, err, at(want))
			}
		}
	}
}

type objectsOverHTTP struct {
	providers.BackupProvider
	http providers.BackupProvider
}

func (p objectsOverHTTP) Download(remote, local string) error {
	if strings.Contains(remote, "/files/") {
		return p.http.Download(remote, local)
	}
	return p.BackupProvider.Download(remote, local)
}

// A file that cannot be opened here costs no request.
func TestRecoveryDownload_LocalFailureAsksNoServer(t *testing.T) {
	for _, attested := range []bool{false, true} {
		var asked atomic.Int64
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			asked.Add(1)
			_, _ = w.Write([]byte("x"))
		}))
		defer server.Close()
		const id = "snap-links"
		h := newRecoveryDownloadProvider(context.Background(), server.URL, "brz_rec_test", &AuthenticatedDownloadDescriptor{
			Type: "breeze_proxy", Method: "GET", URL: server.URL + "/dl", TokenHeaderName: "authorization",
			TokenHeaderFormat: "Bearer <recovery-token>", PathQueryParam: "path", PathPrefix: "snapshots/" + id,
		})
		root := t.TempDir()
		// A name that is too long fails for every account.
		long := strings.Repeat("n", 300)
		var entries []linkFile
		for i := range maxConsecutiveDownloadFailures + 5 {
			entries = append(entries, linkFile{path: filepath.Join(root, fmt.Sprintf("%s%d", long, i)), content: "x"})
		}
		entries = append(entries, linkFile{path: filepath.Join(root, "last"), content: "x"})
		res := recoverLinksFrom(t, attested, nil, nil, func(p providers.BackupProvider) providers.BackupProvider {
			return objectsOverHTTP{p, h}
		}, entries...)
		want := int64(1)
		if attested { // The staging file has a short name: the rename fails.
			want = int64(len(entries))
		}
		if res.FilesRestored != 1 || res.FailedFiles != len(entries)-1 || asked.Load() != want {
			t.Fatalf("attested %v: asked %d times, result = %+v", attested, asked.Load(), res)
		}
	}
}

// A request that fails leaves the machine's file as it is, and no empty file
// where there was none.
func TestRecoveryDownload_FailedRequestLeavesTheTarget(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	h := newRecoveryDownloadProvider(context.Background(), server.URL, "brz_rec_test", &AuthenticatedDownloadDescriptor{
		Type: "breeze_proxy", Method: "GET", URL: server.URL + "/dl", TokenHeaderName: "authorization",
		TokenHeaderFormat: "Bearer <recovery-token>", PathQueryParam: "path", PathPrefix: "snapshots/s",
	})
	dir := t.TempDir()
	old := filepath.Join(dir, "old")
	if err := os.WriteFile(old, []byte("of the machine"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{old, filepath.Join(dir, "new")} {
		if err := h.Download("snapshots/s/files/x", name); err == nil {
			t.Fatal("no error")
		}
	}
	wantFile(t, old, "of the machine")
	if left, err := os.ReadDir(dir); err != nil || len(left) != 1 {
		t.Fatalf("left behind: %v %v", left, err)
	}
}

// A full disk stops the recovery after the usual number of failures, also
// when it already shows as a file or folder that cannot be created.
func TestRestoreFiles_AFullDiskStopsTheRecovery(t *testing.T) {
	full := &os.PathError{Op: "open", Path: "f", Err: diskFullError}
	if isLocalFailure(full, "f") {
		t.Error("a full disk is no reason to go on")
	}
	orig := mkdirAllFn
	mkdirAllFn = func(p string, mode os.FileMode) error {
		if strings.Contains(p, "full") {
			return &os.PathError{Op: "mkdir", Path: p, Err: diskFullError}
		}
		return orig(p, mode)
	}
	t.Cleanup(func() { mkdirAllFn = orig })
	for _, kind := range []string{"", "dir"} {
		root := t.TempDir()
		manifest := contentManifest()
		for i := range maxConsecutiveDownloadFailures + 5 {
			m := contentManifest(filepath.Join(root, "full", fmt.Sprintf("d%d", i), "f"))
			m.Files[0].Kind = kind
			manifest.Files = append(manifest.Files, m.Files...)
		}
		_, _, _, failed, err := restoreFiles(context.Background(), manifest, nil, nil, RecoveryConfig{}, &destRecorder{})
		if failed != maxConsecutiveDownloadFailures || err == nil || !strings.Contains(err.Error(), "consecutive") {
			t.Errorf("kind %q: failed %d, %v", kind, failed, err)
		}
	}
}
