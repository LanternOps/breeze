package backup

import (
	"context"
	"os"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// restoreNameFold is a var for tests.
var restoreNameFold = linkcontent.HostNameFold()

// linksWithContent holds the links of a restore that may give way to content
// (package linkcontent). It keeps the links, on disk, and never the other
// entries.
type linksWithContent struct {
	*linkcontent.Links
	index *restoreIndex
	left  int // links left out
}

// linkIndex lets restoreIndex tell "absent" from "empty".
type linkIndex struct{ *restoreIndex }

func (x linkIndex) Get(key string) (string, bool, error) {
	at, value, err := x.find(key)
	return value, at != 0, err
}

func (x linkIndex) Put(key, value string) error { return x.put(key, value) }

// findLinksWithContent returns nil when the restore holds no link. lands
// reports whether the restore will create a junction.
func findLinksWithContent(ctx context.Context, scratch string, files, links, dirs *entrySpool, junctions []SnapshotJunction, lands func(SnapshotJunction) bool, activity func(string, string)) (*linksWithContent, error) {
	if links.n+len(junctions) == 0 {
		return nil, nil
	}
	index, err := newRestoreIndex(scratch)
	if err != nil {
		return nil, err
	}
	found, err := linkcontent.Find(func(linksOnly bool, visit func(linkcontent.Entry) error) error {
		each := func(spool *entrySpool, kind linkcontent.Kind) error {
			return spool.replay(func(batch []SnapshotFile) error {
				if activity != nil {
					activity("preparing", "Comparing links with restored content")
				}
				for _, f := range batch {
					if group, path, ok := linkPlace(restoreSourcePath(f)); ok {
						if err := visit(linkcontent.Entry{Group: group, Path: path, Kind: kind}); err != nil {
							return err
						}
					}
				}
				return ctx.Err()
			})
		}
		if !linksOnly {
			if err := each(files, linkcontent.File); err != nil {
				return err
			}
			if err := each(dirs, linkcontent.Folder); err != nil {
				return err
			}
		}
		if err := each(links, linkcontent.Link); err != nil {
			return err
		}
		for _, j := range junctions {
			group, path, ok := linkPlace(j.restorePath())
			if !ok {
				continue
			}
			kind := linkcontent.Refused
			if lands(j) {
				kind = linkcontent.Link
			}
			if err := visit(linkcontent.Entry{Group: group, Path: path, Kind: kind}); err != nil {
				return err
			}
		}
		return ctx.Err()
	}, linkIndex{index}, restoreNameFold)
	if err != nil {
		index.close()
		return nil, err
	}
	return &linksWithContent{Links: found, index: index}, nil
}

func (l *linksWithContent) close() {
	if l != nil {
		l.index.close()
	}
}

// linkPlace splits a recorded path into its volume and its path under the
// restore target. The volume is the group: C:\x and D:\x share a place under
// an alternate target, but neither is the other's content. ok is false for a
// path the restore refuses.
func linkPlace(recorded string) (volume, relative string, ok bool) {
	relative, err := restoreRelativePath(recorded)
	return strings.ToUpper(strings.TrimPrefix(volumeName(recorded), `\\?\`)), relative, err == nil
}

// leftOut reports whether the link recorded at recorded gives way to
// content, and counts it for the note. Call it when the link's turn comes,
// after the files are in place.
func (l *linksWithContent) leftOut(recorded string) (bool, error) {
	if l == nil {
		return false, nil
	}
	volume, relative, ok := linkPlace(recorded)
	if !ok {
		return false, nil
	}
	left, err := l.LeftOut(volume, relative)
	if left {
		l.left++
	}
	return left, err
}

// notes describes the links left out. Call it when every entry had its turn.
func (l *linksWithContent) notes(targetBase string, links *entrySpool, junctions []SnapshotJunction) ([]string, error) {
	if l == nil || l.left == 0 {
		return nil, nil
	}
	return l.Notes(func(visit func(linkcontent.Noted) error) error {
		note := func(recorded, target string) error {
			volume, relative, ok := linkPlace(recorded)
			if !ok {
				return nil
			}
			return visit(linkcontent.Noted{Group: volume, Path: relative, Display: recorded, Target: target, Now: func() linkcontent.Place {
				info, err := securefs.StatFile(targetBase, relative) // refuses a link
				switch {
				case err != nil:
					return linkcontent.Other
				case info.IsDir():
					return linkcontent.PlainFolder
				case info.Mode().IsRegular():
					return linkcontent.PlainFile
				}
				return linkcontent.Other
			}})
		}
		if err := links.replay(func(batch []SnapshotFile) error {
			for _, f := range batch {
				if err := note(restoreSourcePath(f), f.LinkTarget); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
		for _, j := range junctions {
			if err := note(j.restorePath(), j.Target); err != nil {
				return err
			}
		}
		return nil
	})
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
