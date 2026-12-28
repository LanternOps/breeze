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
// share this rule. A recovery in place makes one exception: a link with
// content only below it comes back first and carries that content (OnlyBelow,
// GiveWay). The entries of the run decide, before its first file is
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

	// belowIt marks a link with content below its path and none at it.
	belowIt Kind = 'b'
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
	// differ share one place. folder: the content lies below that path, or
	// is a folder there.
	Same func(group, link, content string, folder bool) bool

	// index maps a link's path to "" until content is found for it. The
	// exact spelling then maps to the kind (File, Folder or belowIt), the
	// folded one to the kind and the path as the content spells it.
	index Index
	fold  func(string) string

	lastGroup, lastParent string // folders above this one are done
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
		if err := l.mark(e.Group, parent, belowIt); err != nil {
			return err
		}
	}
	return nil
}

func (l *Links) mark(group, path string, kind Kind) error {
	set := func(key, value string) error {
		marked, found, err := l.index.Get(key)
		// Content at the path counts for more than content below it.
		if err != nil || !found || marked != "" && (Kind(marked[0]) != belowIt || kind == belowIt) {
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

// OnlyBelow reports whether all content for the link at path lies below it.
// spelling is the path as the content spells it.
func (l *Links) OnlyBelow(group, path string) (spelling string, only bool, err error) {
	content, _, err := l.index.Get(exactKey(group, path))
	if err != nil || content != "" {
		return path, content != "" && Kind(content[0]) == belowIt, err
	}
	if l.fold != nil {
		content, _, err = l.index.Get(l.foldedKey(group, path))
	}
	if err != nil || content == "" {
		return "", false, err
	}
	return content[1:], Kind(content[0]) == belowIt, nil
}

// GiveWay decides that content replaces the link at path: a File there, or a
// Folder with content.
func (l *Links) GiveWay(group, path string, content Kind) error {
	return l.index.Put(exactKey(group, path), string(content))
}

// LeftOut reports whether the link at path gives way to content. Call it
// when the files are in place.
func (l *Links) LeftOut(group, path string) (bool, error) {
	if l == nil {
		return false, nil
	}
	content, _, err := l.index.Get(exactKey(group, path))
	if err != nil || content != "" {
		return content != "", err
	}
	if l.fold == nil {
		return false, nil
	}
	content, _, err = l.index.Get(l.foldedKey(group, path))
	if err != nil || content == "" || !l.Same(group, path, content[1:], Kind(content[0]) != File) {
		return false, err
	}
	// Decided: from now on content replaces this link for certain.
	return true, l.index.Put(exactKey(group, path), content[:1])
}

// Place is what stands at the path of a link when the run is over.
type Place byte

const (
	Other       Place = iota // nothing, a link, or anything else
	PlainFile                // a file
	PlainFolder              // a folder that is no link
)

// Noted is one link for Notes. Display names it, Target is where it led, and
// Now looks at its path.
type Noted struct {
	Group, Path, Display, Target string
	Now                          func() Place
}

// Notes describes the links left out, by what stands in their place at the
// end of the run. each visits the links; those that no content replaces are
// passed over.
func (l *Links) Notes(each func(visit func(Noted) error) error) ([]string, error) {
	if l == nil {
		return nil, nil
	}
	var file, folder, neither Examples
	if err := each(func(n Noted) error {
		content, _, err := l.index.Get(exactKey(n.Group, n.Path))
		if err != nil || content == "" {
			return err
		}
		isFile := Kind(content[0]) == File
		n.Display += " (led to " + n.Target + ")"
		switch place := n.Now(); {
		case place == PlainFile && isFile:
			file.Add(n.Display)
		case place == PlainFolder && !isFile:
			folder.Add(n.Display)
		default:
			neither.Add(n.Display)
		}
		return nil
	}); err != nil {
		return nil, err
	}
	var out []string
	for _, note := range []struct {
		Examples
		text string
	}{
		{file, "the backup also holds the file behind each link under the same path. Breeze restores the file, not the link"},
		{folder, "the backup holds selected files or folders below each link, so each one is now an ordinary folder with only that content. Anything else the link led to is no longer reachable under that name"},
		{neither, "the backup also holds content at or below each link's path, but that content could not be restored there"},
	} {
		if note.Count > 0 {
			out = append(out, fmt.Sprintf("%d link(s) not recreated: %s: %s", note.Count, note.text, note.Examples))
		}
	}
	return out, nil
}

// maxNoteExamples and maxNotePathRunes bound a note.
const (
	maxNoteExamples  = 5
	maxNotePathRunes = 512
)

// Examples counts paths and keeps the first few for a note.
type Examples struct {
	Count    int
	examples []string
}

// Add counts a path.
func (n *Examples) Add(path string) {
	n.Count++
	if len(n.examples) >= maxNoteExamples {
		return
	}
	if utf8.RuneCountInString(path) > maxNotePathRunes {
		path = string([]rune(path)[:maxNotePathRunes]) + "…"
	}
	n.examples = append(n.examples, path)
}

func (n Examples) String() string {
	names := strings.Join(n.examples, "; ")
	if more := n.Count - len(n.examples); more > 0 {
		names += fmt.Sprintf(" (+%d more)", more)
	}
	return names
}
