package securefs

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
)

// FileID tells the items of a file system apart, whatever name led to them.
// It says nothing about an item that is gone: its FileID may be used again.
type FileID struct {
	Volume uint64
	Index  [16]byte
}

// Known is false where the file system gives its items no identity. Some
// answer zero then, some all ones, in 64 or in 128 bits.
func (id FileID) Known() bool {
	low, high := binary.LittleEndian.Uint64(id.Index[:]), binary.LittleEndian.Uint64(id.Index[8:])
	const ones = math.MaxUint64
	return (low != 0 || high != 0) && (low != ones || high != 0 && high != ones)
}

// ItemKind is what an item is. A link is never followed.
type ItemKind byte

const (
	ItemOther ItemKind = iota
	ItemFile
	ItemDir
	ItemLink // a symbolic link, junction or mount point
)

// Item is what stands at a place. It is zero for an item that Windows does
// not let this process look at.
type Item struct {
	ID      FileID
	Kind    ItemKind
	Size    int64
	ModTime int64 // nanoseconds
}

// Same reports whether two looks, one right after the other, saw one item.
// Without an identity, size and time have to do.
func (i Item) Same(other Item) bool {
	if i.ID.Known() || other.ID.Known() {
		return i.ID == other.ID && i.Kind == other.Kind
	}
	return i == other
}

// Placement lets the caller of an install see what stands at the place, in
// the folder the install holds open.
type Placement struct {
	// Check runs when something stands there, before anything there is
	// changed. InstallDir also calls it for a folder it has just created. An
	// error ends the install and comes back wrapped.
	Check func(Item) error
	// Found is set when something stood there before.
	Found bool
	// Item is what stands there after a successful install. It is zero when
	// that could not be read, and for a link that was there already: the
	// install did not make that one.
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
	p.Found = true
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

// ListNames calls visit with the name of each item in the folder
// base/relative, "." for base itself, until visit returns an error. It walks
// there as StatFile does and lists the folder it holds open.
func ListNames(base, relative string, visit func(string) error) error {
	clean := "."
	if relative != "." {
		var err error
		if clean, err = CleanRelative(relative); err != nil {
			return err
		}
	}
	folder, err := openFolder(base, clean)
	if err != nil {
		return err
	}
	defer func() { _ = folder.Close() }() // Read only.
	for {
		names, err := folder.Readdirnames(1024)
		for _, name := range names {
			if err := visit(name); err != nil {
				return err
			}
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}
