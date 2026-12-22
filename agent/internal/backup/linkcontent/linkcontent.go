// Package linkcontent decides which links a restore leaves out because the
// backup also holds the content behind them.
//
// A backup follows a link that is itself selected, or that lies above a
// selected folder, and stores the content under the link's path. When the
// link also lies inside another selected folder, that walk records the link
// as well. The manifest then holds a link and, at or below the same path,
// content. Both cannot exist in one place. A restore writes the content and
// leaves the link out, with a note.
//
// The file restore (internal/backup) and the recovery (internal/backup/bmr)
// share this rule. The entries of the run decide, before its first file is
// written, so their order, parallel downloads and an earlier interrupted run
// make no difference. A link stays out even when the content below it fails:
// in its place it would refuse every later attempt to write there.
package linkcontent

import (
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

// Kind is what an entry means for the links of the run.
type Kind byte

const (
	File   Kind = 'f' // content at its path
	Folder Kind = 'd' // a folder at its path
	// Link is a link the run creates: content for the links above it, never
	// for its own path.
	Link Kind = 'l'
	// Refused is a link the run will not create. It is content for nothing.
	Refused Kind = 'r'
)

// Entry is one entry of the run. Path is where it goes, cleaned, relative
// to the volume or folder it is restored under, with this host's separators.
// Entries are compared only within one Group: two entries that meet in one
// place although they came from different places are not each other's
// content.
type Entry struct {
	Group, Path string
	Kind        Kind
}

// Walk visits every entry of the run, or at least every link when linksOnly
// is set. Find walks more than once.
type Walk func(linksOnly bool, visit func(Entry) error) error

// Index holds the paths of the links. A later Put of a key replaces it.
type Index interface {
	Get(key string) (value string, found bool, err error)
	Put(key, value string) error
}

// MapIndex is an Index in memory.
type MapIndex map[string]string

// Get implements Index.
func (m MapIndex) Get(key string) (string, bool, error) { v, ok := m[key]; return v, ok, nil }

// Put implements Index.
func (m MapIndex) Put(key, value string) error { m[key] = value; return nil }

// HostNameFold gives names that this host's usual volumes treat as one the
// same form. It may match too much: the target volume has the last word
// (Links.Same). It is nil where names compare exactly, as on Linux.
func HostNameFold() func(string) string {
	switch runtime.GOOS {
	case "windows":
		return strings.ToUpper
	case "darwin":
		return func(s string) string { return norm.NFC.String(cases.Fold().String(norm.NFC.String(s))) }
	}
	return nil
}

// Links knows which links of a run have content at or below their path. A
// nil *Links knows none.
type Links struct {
	// Certain counts the links that content of the same spelling replaces.
	Certain int64
	// Same asks the target whether a link and content whose spellings
	// differ share one place. below: the content lies below that path, or
	// is a folder there.
	Same func(group, link, content string, below bool) bool

	// index maps a link's path to "" until content is found for it. The
	// exact spelling then maps to the kind (File or Folder), the folded one
	// to the kind and the path as the content spells it.
	index Index
	fold  func(string) string

	lastGroup, lastParent string // folders above this one are done

	beside, below noted
}

// Find reads the entries of a run.
func Find(walk Walk, index Index, fold func(string) string) (*Links, error) {
	l := &Links{index: index, fold: fold}
	if err := walk(true, func(e Entry) error {
		if e.Kind != Link && e.Kind != Refused {
			return nil
		}
		if err := index.Put(exactKey(e.Group, e.Path), ""); err != nil || fold == nil {
			return err
		}
		return index.Put(l.foldedKey(e.Group, e.Path), "")
	}); err != nil {
		return nil, err
	}
	if err := walk(false, l.addContent); err != nil {
		return nil, err
	}
	return l, walk(true, func(e Entry) error {
		if e.Kind != Link && e.Kind != Refused {
			return nil
		}
		certain, _, err := l.Lookup(e.Group, e.Path)
		if certain {
			l.Certain++
		}
		return err
	})
}

func exactKey(group, path string) string { return "=" + group + "\x00" + path }

func (l *Links) foldedKey(group, path string) string { return "~" + group + "\x00" + l.fold(path) }

// addContent marks the links at and above an entry.
func (l *Links) addContent(e Entry) error {
	if e.Kind == Refused {
		return nil
	}
	if e.Kind != Link {
		if err := l.mark(e.Group, e.Path, e.Kind); err != nil {
			return err
		}
	}
	parent := filepath.Dir(e.Path)
	if e.Group == l.lastGroup && parent == l.lastParent {
		return nil
	}
	l.lastGroup, l.lastParent = e.Group, parent
	for ; parent != "." && parent != filepath.Dir(parent); parent = filepath.Dir(parent) {
		if err := l.mark(e.Group, parent, Folder); err != nil {
			return err
		}
	}
	return nil
}

func (l *Links) mark(group, path string, kind Kind) error {
	set := func(key, value string) error {
		marked, found, err := l.index.Get(key)
		if err != nil || !found || marked != "" {
			return err
		}
		return l.index.Put(key, value)
	}
	if err := set(exactKey(group, path), string(kind)); err != nil || l.fold == nil {
		return err
	}
	return set(l.foldedKey(group, path), string(kind)+path)
}

// Lookup reports, for the link at path, whether content of the same spelling
// replaces it (certain), or content of another spelling may (possible), which
// LeftOut puts to the target.
func (l *Links) Lookup(group, path string) (certain, possible bool, err error) {
	if l == nil {
		return false, false, nil
	}
	exact, _, err := l.index.Get(exactKey(group, path))
	if err != nil || exact != "" || l.fold == nil {
		return exact != "", false, err
	}
	other, _, err := l.index.Get(l.foldedKey(group, path))
	return false, other != "", err
}

// LeftOut reports whether the link at path gives way to content, and keeps
// display for the note. Call it once per link, when the files are in place.
func (l *Links) LeftOut(group, path, display string) (bool, error) {
	if l == nil {
		return false, nil
	}
	content, _, err := l.index.Get(exactKey(group, path))
	if err != nil {
		return false, err
	}
	if content == "" {
		if l.fold == nil {
			return false, nil
		}
		content, _, err = l.index.Get(l.foldedKey(group, path))
		if err != nil || content == "" || !l.Same(group, path, content[1:], Kind(content[0]) == Folder) {
			return false, err
		}
	}
	if Kind(content[0]) == Folder {
		l.below.add(display)
	} else {
		l.beside.add(display)
	}
	return true, nil
}

// Notes describes the links left out: one line for links to a file, one for
// links that are now folders.
func (l *Links) Notes() []string {
	if l == nil {
		return nil
	}
	var out []string
	if l.beside.count > 0 {
		out = append(out, fmt.Sprintf("%d link(s) not recreated: the backup also holds the file behind each link under the same path. Breeze restores the file, not the link: %s",
			l.beside.count, l.beside.names()))
	}
	if l.below.count > 0 {
		out = append(out, fmt.Sprintf("%d link(s) not recreated: the backup holds selected files or folders below each link, so each one is now an ordinary folder with only that content. Anything else the link led to is no longer reachable under that name: %s",
			l.below.count, l.below.names()))
	}
	return out
}

// maxNoteExamples and maxNotePathRunes bound a note.
const (
	maxNoteExamples  = 5
	maxNotePathRunes = 512
)

type noted struct {
	count    int
	examples []string
}

func (n *noted) add(path string) {
	n.count++
	if len(n.examples) >= maxNoteExamples {
		return
	}
	if utf8.RuneCountInString(path) > maxNotePathRunes {
		path = string([]rune(path)[:maxNotePathRunes]) + "…"
	}
	n.examples = append(n.examples, path)
}

func (n *noted) names() string {
	names := strings.Join(n.examples, "; ")
	if more := n.count - len(n.examples); more > 0 {
		names += fmt.Sprintf(" (+%d more)", more)
	}
	return names
}
