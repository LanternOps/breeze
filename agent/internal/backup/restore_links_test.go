package backup

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const linkSnapshotID = "test-snap-links"

// linkEntry is one manifest entry: content for a file, link for a symlink,
// neither for a folder.
type linkEntry struct{ path, content, link string }

// writeLinkSnapshot stores a snapshot whose manifest lists entries in the
// given order. Entry i keeps its content in the object files/<i>.gz.
func writeLinkSnapshot(t *testing.T, entries []linkEntry, junctions []SnapshotJunction) *providers.LocalProvider {
	t.Helper()
	provider := privateTestLocalProvider(t, t.TempDir())
	prefix := path.Join("snapshots", linkSnapshotID)
	local := filepath.Join(t.TempDir(), "object")
	snap := Snapshot{ID: linkSnapshotID, Timestamp: time.Now().UTC(), FormatVersion: manifestFormatFidelity, Junctions: junctions}
	for i, e := range entries {
		f := SnapshotFile{SourcePath: e.path, ModTime: time.Now().UTC(), LinkTarget: e.link}
		switch {
		case e.link != "":
			f.Kind = KindSymlink
		case e.content == "":
			f.Kind, f.ModeBits = KindDir, uint32(os.ModeDir|0o755)
		default:
			f.BackupPath, f.Size = path.Join(prefix, "files", fmt.Sprintf("%d.gz", i)), int64(len(e.content))
			if err := os.WriteFile(local, []byte(e.content), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := provider.Upload(local, f.BackupPath); err != nil {
				t.Fatal(err)
			}
		}
		snap.Files = append(snap.Files, f)
	}
	data, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(local, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := provider.Upload(local, path.Join(prefix, "manifest.json")); err != nil {
		t.Fatal(err)
	}
	return provider
}

// wantLinkNotes checks the notes about links left out: how many links gave
// way to a file and how many became folders, and that each path is named in
// its own note.
func wantLinkNotes(t *testing.T, res *RestoreResult, beside, below []string) {
	t.Helper()
	check := func(paths []string, text string) {
		var notes []string
		for _, w := range res.Warnings {
			if strings.Contains(w, "link(s) not recreated: "+text) {
				notes = append(notes, w)
			}
		}
		if len(paths) == 0 && len(notes) == 0 {
			return
		}
		if len(notes) != 1 || !strings.HasPrefix(notes[0], fmt.Sprintf("%d link(s)", len(paths))) {
			t.Fatalf("notes = %q, want one about %q", notes, paths)
		}
		for _, p := range paths[:min(len(paths), 5)] {
			if !strings.Contains(notes[0], p) {
				t.Fatalf("note %q does not name %s", notes[0], p)
			}
		}
	}
	check(beside, "the backup also holds the file behind each link")
	check(below, "the backup holds selected files or folders below each link")
}

// wantUnrestoredNote checks the note about links whose content failed.
func wantUnrestoredNote(t *testing.T, res *RestoreResult, paths ...string) {
	t.Helper()
	for _, w := range res.Warnings {
		if strings.HasPrefix(w, fmt.Sprintf("%d link(s)", len(paths))) && strings.Contains(w, "could not be restored there: "+strings.Join(paths, "; ")) {
			return
		}
	}
	t.Fatalf("warnings = %q, want %q named as not restored", res.Warnings, paths)
}

// rewriteManifest changes the manifest of writeLinkSnapshot.
func rewriteManifest(t *testing.T, provider *providers.LocalProvider, change func(*Snapshot)) {
	t.Helper()
	key, local := path.Join("snapshots", linkSnapshotID, "manifest.json"), filepath.Join(t.TempDir(), "manifest")
	if err := provider.Download(key, local); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(local)
	if err != nil {
		t.Fatal(err)
	}
	var snap Snapshot
	if err := json.Unmarshal(data, &snap); err != nil {
		t.Fatal(err)
	}
	change(&snap)
	if data, err = json.Marshal(snap); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(local, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := provider.Upload(local, key); err != nil {
		t.Fatal(err)
	}
}

// Junctions live in their own manifest array and follow the same rule.
func TestRestoreLinks_JunctionWithContentIsLeftOut(t *testing.T) {
	provider := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/cur/a.txt", content: "a"},
		{path: "/data/empty/dir"},
	}, []SnapshotJunction{
		{SourcePath: "/data/cur", Target: `C:\data\v1`},
		{SourcePath: "/data/empty", Target: `C:\data\v1`},
		{SourcePath: "/data/plain", Target: `C:\data\v1`},
	})
	calls := stubJunctionInstall(t, nil, nil)
	target := t.TempDir()
	res, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: linkSnapshotID, TargetPath: target, JunctionTargetsAsCaptured: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != "completed" || res.FilesRestored != 3 || res.FilesFailed != 0 {
		t.Fatalf("result = %+v", res)
	}
	if len(*calls) != 1 || (*calls)[0].relative != filepath.Join("data", "plain") {
		t.Fatalf("junctions installed = %+v", *calls)
	}
	wantLinkNotes(t, res, nil, []string{"/data/cur", "/data/empty"})
}

// A junction the restore will refuse is no content for the link above it:
// leaving that link out would put nothing in its place.
func TestRestoreLinks_RefusedJunctionIsNoContent(t *testing.T) {
	withWindowsVolumeName(t)
	provider := writeLinkSnapshot(t, []linkEntry{{path: "C:/data/a.txt", content: "a"}}, []SnapshotJunction{
		{SourcePath: "C:/data/cur", Target: `C:\data\v1`},
		{SourcePath: "C:/data/cur/j", Target: `D:\x`},
	})
	calls := stubJunctionInstall(t, nil, nil)
	found, err := findLinksWithContent(context.Background(), t.TempDir(), &entrySpool{}, &entrySpool{}, &entrySpool{},
		[]SnapshotJunction{{SourcePath: "C:/data/cur", Target: `C:\data\v1`}, {SourcePath: "C:/data/cur/j", Target: `D:\x`}},
		func(j SnapshotJunction) bool { return junctionLands(`E:\restore`, j, false) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer found.close()
	if left, err := found.leftOut("C:/data/cur"); left || err != nil {
		t.Fatalf("link left out for a refused junction: %v %v", left, err)
	}
	// As captured, both are restorable, and the upper one gives way.
	res, err := RestoreFromSnapshot(provider, RestoreConfig{
		SnapshotID: linkSnapshotID, TargetPath: t.TempDir(), JunctionTargetsAsCaptured: true, AllowOverwriteOriginals: true,
	}, nil)
	if err != nil || res.Status != "completed" || res.FilesRestored != 2 {
		t.Fatalf("result = %+v %v", res, err)
	}
	if len(*calls) != 1 || (*calls)[0].relative != filepath.Join("data", "cur", "j") {
		t.Fatalf("junctions installed = %+v", *calls)
	}
	wantUnrestoredNote(t, res, "C:/data/cur") // the stub makes no folder
}

// Names equal only by case are put to the target volume, with the spelling
// and the kind of the content. Its answer decides.
func TestRestoreLinks_FoldedNamesAskTheTarget(t *testing.T) {
	orig := restoreNameFold
	restoreNameFold = strings.ToUpper
	t.Cleanup(func() { restoreNameFold = orig })
	files, links := &entrySpool{}, &entrySpool{}
	files.add(&SnapshotFile{SourcePath: "/data/cur/a.txt"})
	files.add(&SnapshotFile{SourcePath: "/data/link"})
	links.add(&SnapshotFile{SourcePath: "/data/Cur", Kind: KindSymlink})
	links.add(&SnapshotFile{SourcePath: "/data/LINK", Kind: KindSymlink})
	for _, answer := range []bool{true, false} {
		found, err := findLinksWithContent(context.Background(), t.TempDir(), files, links, &entrySpool{}, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer found.close()
		var asked []string
		found.Same = func(_, link, content string, folder bool) bool {
			asked = append(asked, fmt.Sprintf("%s=%s folder:%v", filepath.ToSlash(link), filepath.ToSlash(content), folder))
			return answer
		}
		for _, link := range []string{"/data/Cur", "/data/LINK"} {
			if left, err := found.leftOut(link); left != answer || err != nil {
				t.Fatalf("%s left out = %v %v, want %v", link, left, err, answer)
			}
		}
		if got := strings.Join(asked, ", "); got != "data/Cur=data/cur folder:true, data/LINK=data/link folder:false" {
			t.Fatalf("asked %s", got)
		}
		if found.Certain != 0 {
			t.Fatalf("certain = %d", found.Certain)
		}
	}
}

// A restore without links builds no index, whatever its size.
func TestRestoreLinks_NoIndexWithoutLinks(t *testing.T) {
	scratch := t.TempDir()
	spool := func(kind string, n int) *entrySpool {
		s := &entrySpool{dir: scratch}
		t.Cleanup(s.close)
		for i := range n {
			s.add(&SnapshotFile{SourcePath: fmt.Sprintf("/d/%d", i), Kind: kind})
		}
		return s
	}
	files, dirs := spool("", 3000), spool(KindDir, 10)
	found, err := findLinksWithContent(context.Background(), scratch, files, spool(KindSymlink, 0), dirs, nil, nil, nil)
	if err != nil || found != nil {
		t.Fatalf("index built without links: %v %v", found, err)
	}
	found, err = findLinksWithContent(context.Background(), scratch, files, spool(KindSymlink, 1), dirs, nil, nil, nil)
	if err != nil || found == nil {
		t.Fatalf("no index with a link: %v %v", found, err)
	}
	found.close()
}
