//go:build !windows

package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func pathUsers(uids ...int) *PathUsers {
	users := &PathUsers{UIDs: []int{}}
	for _, uid := range uids {
		if uid != 0 {
			users.UIDs = append(users.UIDs, uid)
		}
	}
	return users
}

// linkAt makes a link and returns what stands there.
func linkAt(t *testing.T, name string) os.FileInfo {
	t.Helper()
	if err := os.Symlink("x", name); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(name)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

func leadsTo(t *testing.T, link string) string {
	t.Helper()
	target, err := os.Readlink(link)
	if err != nil {
		t.Fatal(err)
	}
	return target
}

// Whoever owns a folder on the way counts. A folder that is open to everybody
// tells nothing, unless it has the sticky bit, as /tmp has.
func TestLinkPathUsers(t *testing.T) {
	top, err := os.MkdirTemp("/tmp", "breeze-link-*")
	if err != nil {
		t.Skip(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(top) })
	in := filepath.Join(top, "a", "b")
	if err := os.MkdirAll(in, 0o755); err != nil {
		t.Fatal(err)
	}
	alone := top + "-l"
	t.Cleanup(func() { _ = os.Remove(alone) })
	first, second := linkAt(t, filepath.Join(in, "l")), linkAt(t, alone)
	if err := os.Symlink("../a", filepath.Join(top, "way")); err != nil { // leads nowhere
		t.Fatal(err)
	}
	if err := os.Symlink("x/../a", filepath.Join(top, "back")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(top, "x"), 0o755); err != nil {
		t.Fatal(err)
	}
	beside := linkAt(t, filepath.Join(top, "x", "n"))
	me, unknown := pathUsers(os.Geteuid()), &PathUsers{Unknown: true}
	var one linkPathReader // The folders it remembers change meanwhile.
	for _, c := range []struct {
		name   string
		path   string
		link   os.FileInfo
		folder string
		mode   os.FileMode
		want   *PathUsers
	}{
		{"in /tmp", alone, second, "", 0, pathUsers()},
		{"in own folders", filepath.Join(in, "l"), first, "", 0, me},
		{"over a link", filepath.Join(top, "back", "b", "l"), first, "", 0, me},
		{"everybody can write to the folder", filepath.Join(in, "l"), first, in, 0o777, unknown},
		{"everybody, with the sticky bit", filepath.Join(in, "l"), first, in, 0o777 | os.ModeSticky, me},
		{"the group can write", filepath.Join(in, "l"), first, in, 0o775, me},
		{"everybody can write further up", filepath.Join(in, "l"), first, top, 0o757, unknown},
		{"further up, with the sticky bit", filepath.Join(in, "l"), first, top, 0o777 | os.ModeSticky, me},
		{"another link of that name", filepath.Join(in, "l"), second, "", 0, unknown},
		{"no link", filepath.Join(in, "missing"), first, "", 0, unknown},
		{"no folder", filepath.Join(top, "way", "b", "l"), first, "", 0, unknown},
		{"not from the root folder", "l", first, "", 0, unknown},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := one.users(filepath.Join(top, "x", "n"), beside, "x"); !samePathUsers(got, me) {
				t.Fatalf("the folder beside: %+v", got)
			}
			if c.folder != "" {
				if err := os.Chmod(c.folder, c.mode); err != nil {
					t.Fatal(err)
				}
				defer func() { _ = os.Chmod(c.folder, 0o755) }()
			}
			for name, r := range map[string]*linkPathReader{"new": {}, "one for all": &one} {
				if got := r.users(c.path, c.link, "x"); !samePathUsers(got, c.want) || got.UIDs == nil != got.Unknown {
					t.Errorf("%s: %+v, want %+v", name, got, c.want)
				}
			}
		})
	}
}

// ownedTree makes folders and links with their owners below a new folder.
func ownedTree(t *testing.T, folders []string, links map[string]string, owners map[string]int) string {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("only root can give a folder to another account")
	}
	top := t.TempDir()
	for _, folder := range folders {
		if err := os.MkdirAll(filepath.Join(top, folder), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, target := range links {
		if strings.HasPrefix(target, "/") {
			target = top + target
		}
		if err := os.Symlink(target, filepath.Join(top, name)); err != nil {
			t.Fatal(err)
		}
	}
	for name, uid := range owners {
		if err := os.Lchown(filepath.Join(top, name), uid, uid); err != nil {
			t.Fatal(err)
		}
	}
	return top
}

func TestLinkPathUsers_SeveralOwners(t *testing.T) {
	top := ownedTree(t, []string{"srv", "home/u/proj/sub", "home/u/v/deep", "data/www/site"},
		map[string]string{"srv/cur": "x", "srv/www": "/data/www", "home/u/cur": "x", "home/u/proj/cur": "x", "home/u/proj/sub/cur": "x",
			"home/u/v/deep/cur": "x", "data/www/site/cur": "x", "home/u/way": "../../srv", "home/u/own": "v"},
		map[string]int{"home/u": 1000, "home/u/v": 33, "home/u/v/deep": 1000, "data/www/site": 34, "home/u/way": 1001, "home/u/own": 1000, "srv/www": 7})
	var one linkPathReader
	for range 2 {
		for path, want := range map[string]*PathUsers{
			"srv/cur":             pathUsers(),
			"srv/www":             pathUsers(), // its own owner is in its entry
			"srv/www/site/cur":    pathUsers(7, 34),
			"data/www/site/cur":   pathUsers(34),
			"home/u/cur":          pathUsers(1000),
			"home/u/proj/cur":     pathUsers(1000),
			"home/u/proj/sub/cur": pathUsers(1000),
			"home/u/v/deep/cur":   pathUsers(33, 1000),
			"home/u/way/cur":      pathUsers(1000, 1001),
			"home/u/own/deep/cur": pathUsers(33, 1000),
		} {
			path = filepath.Join(top, path)
			link, err := os.Lstat(path)
			if err != nil {
				t.Fatal(err)
			}
			for name, r := range map[string]*linkPathReader{"new": {}, "one for all": &one} {
				if got := r.users(path, link, leadsTo(t, path)); !samePathUsers(got, want) {
					t.Errorf("%s, %s: %+v, want %+v", path, name, got, want)
				}
			}
		}
	}
	// The same place, now other folders.
	for name, uid := range map[string]int{"home/u": 1002, "srv": 5} {
		if err := os.Chown(filepath.Join(top, name), uid, uid); err != nil {
			t.Fatal(err)
		}
	}
	for path, want := range map[string]*PathUsers{"home/u/cur": pathUsers(1002), "srv/cur": pathUsers(5)} {
		path = filepath.Join(top, path)
		link, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := one.users(path, link, leadsTo(t, path)); !samePathUsers(got, want) {
			t.Errorf("%s: %+v, want %+v", path, got, want)
		}
	}
}

// What was found for one link does not change with the next one.
func TestLinkPathUsers_StayWithTheirLink(t *testing.T) {
	folders := []string{"a/b/c/d/e/x", "a/b/c/d/e/y"}
	top := ownedTree(t, folders, map[string]string{folders[0] + "/l": "x", folders[1] + "/l": "x"},
		map[string]int{"a": 1, "a/b": 2, "a/b/c": 3, "a/b/c/d": 4, "a/b/c/d/e": 5, folders[0]: 6, folders[1]: 7})
	var r linkPathReader
	var got []*PathUsers
	for _, folder := range folders {
		path := filepath.Join(top, folder, "l")
		link, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, r.users(path, link, leadsTo(t, path)))
	}
	for i, want := range []*PathUsers{pathUsers(1, 2, 3, 4, 5, 6), pathUsers(1, 2, 3, 4, 5, 7)} {
		if !samePathUsers(got[i], want) {
			t.Errorf("%s: %+v, want %+v", folders[i], got[i], want)
		}
	}
}

// The folder can change between two of its links, and its users with it.
func TestLinkPathUsers_TheFolderChangesBetweenItsLinks(t *testing.T) {
	folder := filepath.Join(t.TempDir(), "in")
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	var r linkPathReader
	if got := r.users(filepath.Join(folder, "a"), linkAt(t, filepath.Join(folder, "a")), "x"); got.Unknown {
		t.Skip("everybody can write to the folder for temporary files")
	}
	if err := os.Chmod(folder, 0o777); err != nil {
		t.Fatal(err)
	}
	if got := r.users(filepath.Join(folder, "b"), linkAt(t, filepath.Join(folder, "b")), "x"); !got.Unknown {
		t.Errorf("the folder is open to everybody now: %+v", got)
	}
}

// The target is read apart from the way. If it is not the one of the link that
// stands there, nobody knows whose it is.
func TestLinkPathUsers_AnotherTarget(t *testing.T) {
	name := filepath.Join(t.TempDir(), "l")
	link := linkAt(t, name)
	for target, want := range map[string]bool{"x": false, "y": true, "": true, "xx": true} {
		if got := new(linkPathReader).users(name, link, target); got.Unknown != want {
			t.Errorf("target %q: %+v", target, got)
		}
	}
}

// stoppingProvider ends the run when the second file is to be uploaded.
type stoppingProvider struct {
	*mockProvider
	stop  func()
	files int
}

func (p *stoppingProvider) Upload(local, remote string) error {
	if strings.Contains(remote, "/files/") {
		if p.files++; p.files == 2 && p.stop != nil {
			p.stop()
			return errors.New("stopped")
		}
	}
	return p.mockProvider.Upload(local, remote)
}

func wantPathUsers(t *testing.T, run string, files []SnapshotFile, links ...string) {
	t.Helper()
	found := map[string]bool{}
	for _, f := range files {
		if f.Kind != KindSymlink {
			if f.PathUsers != nil {
				t.Errorf("%s: %s is no link and has %+v", run, f.SourcePath, f.PathUsers)
			}
			continue
		}
		link, err := os.Lstat(f.SourcePath)
		if err != nil {
			t.Fatal(err)
		}
		want := new(linkPathReader).users(f.SourcePath, link, f.LinkTarget)
		if f.PathUsers == nil || want.Unknown || !samePathUsers(f.PathUsers, want) {
			t.Errorf("%s: %s has %+v, want %+v", run, f.SourcePath, f.PathUsers, want)
		}
		found[f.SourcePath] = true
	}
	for _, link := range links {
		if !found[link] {
			t.Errorf("%s: no entry for %s", run, link)
		}
	}
}

// linkTree has links in the selected folder, below it, and one that is
// selected itself.
func linkTree(t *testing.T, root string) (links []string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"cur", "sub/cur"} {
		link := filepath.Join(root, name)
		if err := os.Symlink("v1", link); err != nil {
			t.Fatal(err)
		}
		links = append(links, link)
	}
	return links
}

// withoutPathUsers makes a stored snapshot one from before the field existed.
func withoutPathUsers(t *testing.T, store *mockProvider, id string) {
	t.Helper()
	key := path.Join(snapshotRootDir, id, snapshotManifestKey)
	var s Snapshot
	if err := json.Unmarshal(store.files[key], &s); err != nil {
		t.Fatal(err)
	}
	for i := range s.Files {
		s.Files[i].PathUsers = nil
	}
	data, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	store.files[key] = data
}

// Every kind of run records it, a run that continues a stopped one as well.
func TestLinkPathUsers_InTheSnapshot(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	defer setUploadRetryDelayForTest(0)()
	for _, pass := range eachFilePass {
		t.Run(pass, func(t *testing.T) {
			t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
			root, other := t.TempDir(), t.TempDir()
			links := linkTree(t, root)
			for i := range 3 {
				settledFile(t, root, fmt.Sprintf("f%d", i), "content")
			}
			selected := filepath.Join(other, "selected")
			if err := os.Symlink(root, selected); err != nil {
				t.Fatal(err)
			}
			links = append(links, selected)
			p := &stoppingProvider{mockProvider: newMockProvider()}
			m := NewBackupManager(BackupConfig{Provider: p, Paths: []string{root, selected}, StagingDir: t.TempDir(), AgentID: "agent"})
			run := func(ctx context.Context) (*BackupJob, []SnapshotFile) {
				job, err := m.RunBackupContext(ctx, nil)
				if ctx.Err() != nil {
					return job, nil
				}
				if err != nil {
					t.Fatal(err)
				}
				return job, storedManifest(t, p.mockProvider, job).Files
			}
			ctx, cancel := context.WithCancel(t.Context())
			p.stop = cancel
			run(ctx)
			if p.files != 2 {
				t.Fatalf("the first run came to %d files", p.files)
			}
			p.stop = nil
			job, files := run(t.Context())
			if p.files != 4 {
				t.Fatalf("%d uploads: the second run did not continue the first", p.files)
			}
			wantPathUsers(t, "continued", files, links...)
			withoutPathUsers(t, p.mockProvider, job.Snapshot.ID)
			next, files := run(t.Context())
			if next.ReferencedFiles != 3 || next.Snapshot.BaseSnapshotID != job.Snapshot.ID {
				t.Fatalf("incremental run %+v", next)
			}
			wantPathUsers(t, "incremental", files, links...)
			m.config.StagingDir, p.mockProvider, p.files = t.TempDir(), newMockProvider(), 0
			_, files = run(t.Context())
			wantPathUsers(t, "full", files, links...)
		})
	}
}

// The parts of a first backup carry it on, up to the closing one and the
// ordinary run after it.
func TestLinkPathUsers_InTheParts(t *testing.T) {
	s := newSeriesServer(t, 6)
	links := linkTree(t, s.root)
	for i := range 2 {
		wantPathUsers(t, fmt.Sprintf("part %d", i), s.slice(t, 3, "", "").Files, links...)
	}
	s.next.SliceKind = "reconcile"
	if _, err := s.run(t, 20, "manifest"); err == nil || s.restart == nil {
		t.Fatal("the closing part was not interrupted")
	}
	j, err := s.run(t, 20, "adopt")
	if err != nil {
		t.Fatal(err)
	}
	closed := s.promote(t, j)
	if closed == nil || closed.CoverageKind != selectionComplete {
		t.Fatalf("closing %+v", j.SeedResult)
	}
	wantPathUsers(t, "closing", closed.Files, links...)
	j, err = s.run(t, 20, "ordinary")
	if err != nil || j.Snapshot == nil {
		t.Fatalf("ordinary %+v: %v", j, err)
	}
	wantPathUsers(t, "ordinary", storedManifest(t, s.store, j).Files, links...)
}

// A later backup in parts, on a base from before the field existed.
func TestLinkPathUsers_InLaterParts(t *testing.T) {
	s := newSeriesServer(t, 6)
	links, series := linkTree(t, s.root), s.next.SeriesID
	autoTrial(t, s)
	withoutPathUsers(t, s.store, s.base)
	s.att = attestationOfStored(t, s.store, s.base)
	s.next.BaseManifestSHA256 = &s.att.ManifestSHA256
	for i := range 3 {
		settledFile(t, s.root, fmt.Sprintf("new%d", i), "new")
	}
	s.slice(t, 1, "", "objects") // Links it did not come to are as in the base.
	s.next.AutoSlice, s.next.SeriesID = false, series
	j, err := s.run(t, 100, "")
	if err != nil {
		t.Fatal(err)
	}
	closed := s.promote(t, j)
	if closed == nil || closed.CoverageKind != selectionComplete {
		t.Fatalf("closing %+v", j.SeedResult)
	}
	wantPathUsers(t, "closing", closed.Files, links...)
}

// The three answers differ from each other and from none, and a reader that
// does not know the field gets the entry as before.
func TestPathUsers_JSON(t *testing.T) {
	entry := SnapshotFile{SourcePath: "/srv/www", Kind: KindSymlink, LinkTarget: "/data/www", Owner: &FileOwner{}}
	without, err := json.Marshal(entry)
	if err != nil {
		t.Fatal(err)
	}
	for text, users := range map[string]*PathUsers{
		"":                                nil,
		`,"pathUsers":{"uids":[]}`:        {UIDs: []int{}},
		`,"pathUsers":{"uids":[33,1000]}`: {UIDs: []int{33, 1000}},
		`,"pathUsers":{"unknown":true}`:   {Unknown: true},
	} {
		entry.PathUsers = users
		with, err := json.Marshal(entry)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Replace(string(with), text, "", 1) != string(without) || !strings.Contains(string(with), text) {
			t.Errorf("%s, want %s in it", with, text)
		}
		var back SnapshotFile
		if err := json.Unmarshal(with, &back); err != nil || !reflect.DeepEqual(back, entry) {
			t.Errorf("read back %+v %v", back.PathUsers, err)
		}
		var older struct {
			SourcePath, Kind, LinkTarget string
			Owner                        *FileOwner
		}
		if err := json.Unmarshal(with, &older); err != nil || older.SourcePath != entry.SourcePath || older.Kind != entry.Kind || older.LinkTarget != entry.LinkTarget || older.Owner == nil {
			t.Errorf("an older reader gets %+v %v", older, err)
		}
	}
}
