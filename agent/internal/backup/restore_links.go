package backup

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// Links whose content is in the backup too.
//
// A backup follows a link that is itself selected, or that lies above a
// selected folder, and stores the content under the link's path. When the
// link also lies inside another selected folder, that walk records the link
// as well. The manifest then holds a link and, at or below the same path,
// content. Both cannot exist in one place. A restore writes the content and
// leaves the link out, with a note and without a failure.
//
// The entries of this restore decide, before the first file is written, so
// their order, parallel downloads and an earlier interrupted run make no
// difference. A link stays out even when the content below it fails: in its
// place it would refuse every later attempt to write there.

// maxLinkNoteExamples bounds the links the note names.
const maxLinkNoteExamples = 5

// restoreNameFold gives names that this host's usual volumes treat as one
// the same form. It may match too much: the target volume has the last word
// (samePlace). nil, as on Linux, compares names exactly. A var for tests.
var restoreNameFold = hostNameFold()

func hostNameFold() func(string) string {
	switch runtime.GOOS {
	case "windows":
		return strings.ToUpper // as parseWindowsPathKey compares names
	case "darwin":
		return foldObjectKey
	}
	return nil
}

// linksWithContent knows which links of a restore have content at or below
// their path. It holds the links, on disk, and never the other entries.
type linksWithContent struct {
	// index maps a link's path to "" until content is found for it. The
	// exact spelling then maps to "x", the folded one to the path as the
	// content spells it, after 'd' (a folder there) or 'f' (a file).
	index *restoreIndex
	fold  func(string) string

	lastVolume, lastParent string // folders above this one are done

	// certain counts the links that content of the same spelling replaces.
	certain int64
	// same asks the target whether a link and content whose spellings
	// differ share one place (samePlace).
	same func(link, content string, folder bool) bool

	count    int
	examples []string
}

// findLinksWithContent returns nil when the restore holds no link. lands
// reports whether the restore will create a junction: one it refuses is no
// content for the links above it.
func findLinksWithContent(ctx context.Context, scratch string, files, links, dirs *entrySpool, junctions []SnapshotJunction, lands func(SnapshotJunction) bool, activity func(string, string)) (*linksWithContent, error) {
	if links.n+len(junctions) == 0 {
		return nil, nil
	}
	index, err := newRestoreIndex(scratch)
	if err != nil {
		return nil, err
	}
	l := &linksWithContent{index: index, fold: restoreNameFold}
	each := func(spool *entrySpool, visit func(string) error) error {
		return spool.replay(func(batch []SnapshotFile) error {
			if activity != nil {
				activity("preparing", "Comparing links with restored content")
			}
			for _, f := range batch {
				if err := visit(restoreSourcePath(f)); err != nil {
					return err
				}
			}
			return ctx.Err()
		})
	}
	err = each(links, l.addLink)
	for i := 0; err == nil && i < len(junctions); i++ {
		err = l.addLink(junctions[i].restorePath())
	}
	if err == nil {
		err = each(files, func(p string) error { return l.addContent(p, 'f') })
	}
	if err == nil {
		err = each(dirs, func(p string) error { return l.addContent(p, 'd') })
	}
	// A link is content for the links above it, not for its own path.
	if err == nil {
		err = each(links, func(p string) error { return l.addContent(p, 0) })
	}
	for i := 0; err == nil && i < len(junctions); i++ {
		if lands(junctions[i]) {
			err = l.addContent(junctions[i].restorePath(), 0)
		}
	}
	if err == nil {
		err = each(links, l.countCertain)
	}
	for i := 0; err == nil && i < len(junctions); i++ {
		err = l.countCertain(junctions[i].restorePath())
	}
	if err != nil {
		l.close()
		return nil, err
	}
	return l, nil
}

func (l *linksWithContent) close() {
	if l != nil {
		l.index.close()
	}
}

// linkPath splits a recorded path into its volume and its path under the
// restore target. The volume counts: C:\x and D:\x share a place under an
// alternate target, but neither is the other's content. ok is false for a
// path the restore refuses.
func linkPath(recorded string) (volume, relative string, ok bool) {
	relative, err := restoreRelativePath(recorded)
	return strings.ToUpper(strings.TrimPrefix(volumeName(recorded), `\\?\`)), relative, err == nil
}

func exactLinkKey(volume, relative string) string { return "=" + volume + "\x00" + relative }

func (l *linksWithContent) foldedLinkKey(volume, relative string) string {
	return "~" + volume + "\x00" + l.fold(relative)
}

func (l *linksWithContent) addLink(recorded string) error {
	volume, relative, ok := linkPath(recorded)
	if !ok {
		return nil
	}
	if err := l.index.put(exactLinkKey(volume, relative), ""); err != nil || l.fold == nil {
		return err
	}
	return l.index.put(l.foldedLinkKey(volume, relative), "")
}

func (l *linksWithContent) countCertain(recorded string) error {
	volume, relative, ok := linkPath(recorded)
	if !ok {
		return nil
	}
	exact, err := l.index.get(exactLinkKey(volume, relative))
	if exact != "" {
		l.certain++
	}
	return err
}

// addContent marks the links at (kind 'f' or 'd') and above an entry.
func (l *linksWithContent) addContent(recorded string, kind byte) error {
	volume, relative, ok := linkPath(recorded)
	if !ok {
		return nil
	}
	if kind != 0 {
		if err := l.mark(volume, relative, kind); err != nil {
			return err
		}
	}
	parent := filepath.Dir(relative)
	if volume == l.lastVolume && parent == l.lastParent {
		return nil
	}
	l.lastVolume, l.lastParent = volume, parent
	for ; parent != "." && parent != filepath.Dir(parent); parent = filepath.Dir(parent) {
		if err := l.mark(volume, parent, 'd'); err != nil {
			return err
		}
	}
	return nil
}

func (l *linksWithContent) mark(volume, relative string, kind byte) error {
	set := func(key, value string) error {
		at, marked, err := l.index.find(key)
		if err != nil || at == 0 || marked != "" {
			return err
		}
		return l.index.put(key, value)
	}
	if err := set(exactLinkKey(volume, relative), "x"); err != nil || l.fold == nil {
		return err
	}
	return set(l.foldedLinkKey(volume, relative), string(kind)+relative)
}

// leftOut reports whether the link recorded at recorded gives way to
// content, and counts it for the note. Call it when the link's turn comes,
// after the files are in place.
func (l *linksWithContent) leftOut(recorded string) (bool, error) {
	if l == nil {
		return false, nil
	}
	volume, relative, ok := linkPath(recorded)
	if !ok {
		return false, nil
	}
	exact, err := l.index.get(exactLinkKey(volume, relative))
	if err != nil {
		return false, err
	}
	if exact == "" {
		if l.fold == nil {
			return false, nil
		}
		content, err := l.index.get(l.foldedLinkKey(volume, relative))
		if err != nil || content == "" || !l.same(relative, content[1:], content[0] == 'd') {
			return false, err
		}
	}
	l.count++
	if len(l.examples) < maxLinkNoteExamples {
		l.examples = append(l.examples, refusalPath(recorded))
	}
	return true, nil
}

// samePlace asks the target volume whether two spellings name one item. A
// folder that only holds empty folders or links is not there yet, so it is
// created first. When the content is missing (it failed) or cannot be
// reached, the answer is no and the link is restored as any other.
func samePlace(targetBase, link, content string, folder bool) bool {
	if folder {
		// An error shows below: the folder is then not there to compare.
		_ = securefs.InstallDir(targetBase, content, 0, false, nil, time.Time{})
	}
	a, err := securefs.StatFile(targetBase, content)
	if err != nil {
		return false
	}
	b, err := securefs.StatFile(targetBase, link)
	return err == nil && os.SameFile(a, b)
}

// note describes the links left out, "" when there are none.
func (l *linksWithContent) note() string {
	if l == nil || l.count == 0 {
		return ""
	}
	more := ""
	if n := l.count - len(l.examples); n > 0 {
		more = fmt.Sprintf(" (+%d more)", n)
	}
	return fmt.Sprintf("%d link(s) not recreated: the backup also holds the content behind each link under the same path. Breeze restores the content, not the link: %s%s",
		l.count, strings.Join(l.examples, "; "), more)
}
