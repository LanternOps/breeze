package securefs

import (
	"errors"
	"fmt"
	"io/fs"
)

// FileID tells the items of a file system apart, whatever name led to them.
// It says nothing about an item that is gone: its FileID may be used again.
type FileID struct {
	Volume uint64
	Index  [16]byte
}

// Known is false where the file system gives its items no identity.
func (id FileID) Known() bool { return id.Index != [16]byte{} }

// ItemKind is what an item is. A link is never followed.
type ItemKind byte

const (
	ItemOther ItemKind = iota
	ItemFile
	ItemDir
	ItemLink // a symbolic link, junction or mount point
)

// Item is what stands at a place. Two looks at one unchanged item are equal.
type Item struct {
	ID      FileID
	Kind    ItemKind
	Size    int64
	ModTime int64 // nanoseconds
}

// Placement lets the caller of an install see what stands at the place, in
// the folder the install holds open.
type Placement struct {
	// Check runs when something stands there, before anything there is
	// changed. InstallDir also calls it for a folder it has just created. An
	// error ends the install and comes back wrapped.
	Check func(Item) error
	// Item is what stands there after a successful install. It is zero when
	// that could not be read.
	Item Item
}

func (p *Placement) check(look func() (Item, error)) error {
	if p == nil || p.Check == nil {
		return nil
	}
	item, err := look()
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("look at what is there: %w", err)
	}
	return p.Check(item)
}

func (p *Placement) placed(look func() (Item, error)) {
	if p != nil {
		p.Item, _ = look() // zero on an error
	}
}

// Inspect reports what stands at base/relative. It walks there as StatFile
// does, but also describes a link and needs no access to the item itself.
func Inspect(base, relative string) (Item, error) {
	clean, err := CleanRelative(relative)
	if err != nil {
		return Item{}, err
	}
	if base == "" {
		return Item{}, errors.New("base is required")
	}
	return inspect(base, clean)
}
