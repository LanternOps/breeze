package backup

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// restorePlaces keeps an entry of the snapshot from replacing what the same
// restore put in the target from another source path. Names that differ in
// the source can be one place in the target: upper and lower case, Unicode
// forms, short names, or one path on two drives. The target's file system
// decides, not the names: when something stands at a place, its identity
// tells whether this run put it there. The first entry stays.
//
// The records are on disk, two for a file: under the identity of the item,
// and under its folded path. The second one finds the item where identities
// do not last (FAT on Linux) and those of an earlier run. A record only names
// a candidate. What stands at both paths now has the last word.
//
// A nil *restorePlaces knows nothing.
type restorePlaces struct {
	base  string
	index *restoreIndex
	// err is the first failure of the index. Without it the restore cannot
	// tell its own files, so it ends.
	err error

	lastFolder string
	merged     linkcontent.Examples // folders that went into another one
}

// placeRecord is an entry this restore put in the target.
type placeRecord struct {
	kind    securefs.ItemKind
	content string // equal for entries that are no loss to each other, "" if unknown
	path    string // as recorded in the snapshot
}

// placeUse is what a record says about an item: the entry there, or, for a
// folder, the entry whose owner, permissions and attributes it has.
type placeUse byte

const (
	placeEntry    placeUse = 'e'
	placeMetadata placeUse = 'm'
	placeSeen     placeUse = 's' // folder paths already looked at
)

// placeTakenError says that the place of an entry holds another one.
type placeTakenError struct{ by placeRecord }

func (e *placeTakenError) Error() string { return "the place is taken by " + e.by.path }

func newRestorePlaces(scratch, base string) (*restorePlaces, error) {
	// Mostly written: a new file or folder needs no look at older records.
	index, err := newRestoreIndexOf(scratch, 1<<19)
	if err != nil {
		return nil, err
	}
	return &restorePlaces{base: base, index: index}, nil
}

func (p *restorePlaces) close() {
	if p != nil {
		p.index.close()
	}
}

func (p *restorePlaces) fail(err error) error {
	if err != nil && p.err == nil {
		p.err = fmt.Errorf("could not keep the list of restored files. Check free space in the helper state folder and run the restore again: %w", err)
	}
	return p.err
}

func (p *restorePlaces) failure() error {
	if p == nil {
		return nil
	}
	return p.err
}

func nameKey(use placeUse, name string) string {
	sum := sha256.Sum256([]byte(name))
	return string(use) + "n" + string(sum[:16])
}

func idKey(use placeUse, id securefs.FileID) string {
	return string(binary.LittleEndian.AppendUint64([]byte{byte(use), 'i'}, id.Volume)) + string(id.Index[:])
}

// put records an entry. The identity is unknown for one of an earlier run.
func (p *restorePlaces) put(use placeUse, relative string, id securefs.FileID, r placeRecord) {
	if p == nil || p.err != nil {
		return
	}
	value := append([]byte{byte(r.kind)}, binary.AppendUvarint(nil, uint64(len(r.content)))...)
	value = append(append(value, r.content...), r.path...)
	at := p.index.end + 1
	err := p.index.put(nameKey(use, foldObjectKey(relative)), string(value))
	if err == nil && id.Known() {
		err = p.index.put(idKey(use, id), string(binary.AppendUvarint(nil, uint64(at))))
	}
	_ = p.fail(err)
}

func parsePlaceRecord(value string) (placeRecord, error) {
	if value == "" {
		return placeRecord{}, errors.New("empty record of a restored item")
	}
	data := []byte(value[1:])
	size, n := binary.Uvarint(data)
	if n <= 0 || size > uint64(len(data)-n) {
		return placeRecord{}, errors.New("incomplete record of a restored item")
	}
	data = data[n:]
	return placeRecord{kind: securefs.ItemKind(value[0]), content: string(data[:size]), path: string(data[size:])}, nil
}

// other returns the entry with another source path that holds the item now
// standing at relative, or nil.
func (p *restorePlaces) other(use placeUse, recorded, relative string, now securefs.Item) (*placeRecord, error) {
	if p == nil {
		return nil, nil
	}
	if p.err != nil {
		return nil, p.err
	}
	candidate := func(at int64, value string, err error) (*placeRecord, error) {
		if err != nil || at == 0 {
			return nil, p.fail(err)
		}
		r, err := parsePlaceRecord(value)
		if err != nil {
			return nil, p.fail(err)
		}
		return &r, nil
	}
	byID := func() (*placeRecord, error) {
		if !now.ID.Known() {
			return nil, nil
		}
		found, value, err := p.index.find(idKey(use, now.ID))
		if err != nil || found == 0 {
			return nil, p.fail(err)
		}
		at, n := binary.Uvarint([]byte(value))
		if n <= 0 || at == 0 || at > uint64(p.index.end) {
			return nil, p.fail(errors.New("incomplete record of a restored item"))
		}
		_, _, value, err = p.index.read(int64(at))
		return candidate(int64(at), value, err)
	}
	byName := func() (*placeRecord, error) {
		return candidate(p.index.find(nameKey(use, foldObjectKey(relative))))
	}
	for _, look := range []func() (*placeRecord, error){byID, byName} {
		r, err := look()
		if err != nil {
			return nil, err
		}
		if r == nil {
			continue
		}
		theirVolume, theirs, ok := linkPlace(r.path)
		if !ok {
			continue
		}
		if volume, own, _ := linkPlace(recorded); theirVolume == volume && theirs == own {
			return nil, nil // the same source
		}
		if there, err := securefs.Inspect(p.base, theirs); err == nil && there.Same(now) {
			return r, nil
		}
	}
	return nil, nil
}

// check is a securefs.Placement's Check for an entry: it refuses a place that
// holds another entry (*placeTakenError).
func (p *restorePlaces) check(use placeUse, recorded, relative string) func(securefs.Item) error {
	return func(now securefs.Item) error {
		r, err := p.other(use, recorded, relative, now)
		if err != nil {
			return err
		}
		if r != nil {
			return &placeTakenError{*r}
		}
		return nil
	}
}

// folders notes the folders above an entry, and the folder at relative
// itself. Two source folders that become one are no loss, but they can have
// only one owner and one set of permissions.
func (p *restorePlaces) folders(recorded, relative string) {
	if p == nil || recorded == p.lastFolder {
		return
	}
	p.lastFolder = recorded
	for ; relative != "."; recorded, relative = filepath.Dir(recorded), filepath.Dir(relative) {
		if p.err != nil {
			return
		}
		volume, own, _ := linkPlace(recorded)
		key := nameKey(placeSeen, volume+"\x00"+own)
		if seen, _, err := p.index.find(key); err != nil || seen != 0 {
			_ = p.fail(err)
			return
		}
		if err := p.fail(p.index.put(key, "")); err != nil {
			return
		}
		now, err := securefs.Inspect(p.base, relative)
		if err != nil || now.Kind != securefs.ItemDir {
			continue
		}
		r, err := p.other(placeEntry, recorded, relative, now)
		switch {
		case err != nil:
			return
		case r != nil:
			p.merged.Add(recorded + " (with " + r.path + ")")
		default:
			p.put(placeEntry, relative, now.ID, placeRecord{kind: securefs.ItemDir, path: recorded})
		}
	}
}

// note is the summary about folders that became one.
func (p *restorePlaces) note() []string {
	if p == nil || p.merged.Count == 0 {
		return nil
	}
	return []string{fmt.Sprintf("%d folder(s) have the same place in the target folder as another folder of the backup, so each pair is now one folder. It has the files of both, but the owner, permissions and attributes of only one: %s", p.merged.Count, p.merged)}
}

// claimed records the folder whose metadata the item at its place has.
func (p *restorePlaces) claimed(recorded, relative string, id securefs.FileID) {
	p.put(placeMetadata, relative, id, placeRecord{kind: securefs.ItemDir, path: recorded})
}

// claimRestricted is claimed for a folder restricted ahead of the files.
func (p *restorePlaces) claimRestricted(recorded string) {
	relative, err := restoreRelativePath(recorded)
	if p == nil || err != nil {
		return
	}
	// Without a look at it, the name has to do.
	now, _ := securefs.Inspect(p.base, relative)
	if r, err := p.other(placeMetadata, recorded, relative, now); err == nil && r == nil {
		p.claimed(recorded, relative, now.ID)
	}
}

// earlier records the files an interrupted run restored, by path only. A file
// that failed then must not replace one that is there.
func (p *restorePlaces) earlier(ctx context.Context, files *entrySpool, resume *resumeTracker, activity func(string, string)) error {
	if !resume.any() {
		return nil
	}
	return files.replay(func(batch []SnapshotFile) error {
		if activity != nil {
			activity("resume", "Comparing saved restore progress")
		}
		for _, f := range batch {
			if !resume.completed(f.BackupPath) {
				continue
			}
			recorded := restoreSourcePath(f)
			if relative, err := restoreRelativePath(recorded); err == nil {
				p.put(placeEntry, relative, securefs.FileID{}, fileRecord(recorded, f))
			}
		}
		return errors.Join(ctx.Err(), p.err)
	})
}

// fileRecord is the record of a file. Files with one hash and size are no
// loss to each other. The hash of a volatile file may not be that of its
// bytes.
func fileRecord(recorded string, f SnapshotFile) placeRecord {
	r := placeRecord{kind: securefs.ItemFile, path: recorded}
	if sum, err := hex.DecodeString(f.Checksum); err == nil && len(sum) > 0 && !f.Volatile {
		r.content = string(binary.AppendVarint(sum, f.Size))
	}
	return r
}

func linkRecord(recorded, target string) placeRecord {
	return placeRecord{kind: securefs.ItemLink, content: target, path: recorded}
}

// junction records a junction, for a later one with the same place.
func (p *restorePlaces) junction(recorded, relative, target string) {
	if p == nil {
		return
	}
	if there, err := securefs.Inspect(p.base, relative); err == nil {
		p.put(placeEntry, relative, there.ID, linkRecord(recorded, target))
	}
	p.folders(filepath.Dir(recorded), filepath.Dir(relative))
}

func (r placeRecord) sameContent(other placeRecord) bool {
	return r.content != "" && r.kind == other.kind && r.content == other.content
}

// explain returns the warning for an entry that could not be created because
// another one holds its place, or that of a folder above it. "" when that is
// not the reason. kind is what the entry is.
func (p *restorePlaces) explain(recorded, relative string, kind securefs.ItemKind, failure error) string {
	if p == nil {
		return ""
	}
	if taken, ok := errors.AsType[*placeTakenError](failure); ok {
		return placeTakenWarning(recorded, recorded, taken.by.path)
	}
	for place := recorded; relative != "."; place, relative = filepath.Dir(place), filepath.Dir(relative) {
		now, err := securefs.Inspect(p.base, relative)
		if err != nil {
			continue
		}
		if now.Kind == securefs.ItemDir && (place != recorded || kind == securefs.ItemDir) {
			return "" // a folder in the place of a folder is in nobody's way
		}
		if r, err := p.other(placeEntry, place, relative, now); err == nil && r != nil {
			return placeTakenWarning(recorded, place, r.path)
		}
		return ""
	}
	return ""
}

// placeTakenWarning tells why entry was not restored: place, which is the
// entry or a folder above it, has the same place in the target as kept.
func placeTakenWarning(entry, place, kept string) string {
	volume, relative, _ := linkPlace(place)
	keptVolume, keptRelative, _ := linkPlace(kept)
	why := "the target folder takes the two names for one"
	switch {
	case relative == keptRelative && volume != keptVolume:
		why = "files from all drives go into the same target folder"
	case relative != keptRelative && strings.EqualFold(relative, keptRelative):
		why = "the target folder does not tell upper and lower case apart"
	}
	where := "its place"
	if place != entry {
		where = "the place of its folder " + place
	}
	return fmt.Sprintf("could not restore %s: %s is already in %s, and %s. Breeze kept what it restored first. To get %s too, restore it on its own to another folder", entry, kept, where, why, entry)
}
