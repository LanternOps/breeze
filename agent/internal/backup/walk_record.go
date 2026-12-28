package backup

import (
	"bytes"
	"encoding/binary"
	"errors"
	"os"
	"time"
)

const walkPathLimit = 1 << 20

var errInvalidWalkRecord = errors.New("invalid backup walk record")
var walkOrder = binary.LittleEndian

// The snapshot path comes first so comparisons never decode the payload.
func walkKey(b []byte) []byte {
	if len(b) < 4 {
		return nil
	}
	n := walkOrder.Uint32(b)
	if uint64(n) > uint64(len(b)-4) {
		return nil
	}
	return b[4 : 4+n]
}

func walkLess(a, b []byte) bool { return bytes.Compare(walkKey(a), walkKey(b)) < 0 }

func encodeWalkRecord(f backupFile, seq uint64) ([]byte, error) {
	fields := [...]string{f.snapshotPath, f.sourcePath, f.originalPath, f.linkTarget, f.kind}
	if len(f.sd) != 0 || f.walkSlot < sdOverflow {
		return nil, errInvalidWalkRecord
	}
	// A signed varint fits common slots and the overflow marker in one
	// byte without imposing a descriptor limit on whole-machine walks.
	var slot [binary.MaxVarintLen64]byte
	n := binary.PutVarint(slot[:], int64(f.walkSlot))
	size := 4*len(fields) + 24 + 12 + 1 + n
	if f.owner != nil {
		size += 16
	}
	if f.pathUsers != nil {
		size += binary.MaxVarintLen64 * (1 + len(f.pathUsers.UIDs))
	}
	for _, s := range fields {
		if len(s) > walkPathLimit {
			return nil, errInvalidWalkRecord
		}
		size += len(s)
	}
	b := make([]byte, 0, size)
	for _, s := range fields {
		b = walkOrder.AppendUint32(b, uint32(len(s)))
		b = append(b, s...)
	}
	b = walkOrder.AppendUint64(b, seq)
	b = walkOrder.AppendUint64(b, uint64(f.size))
	b = walkOrder.AppendUint64(b, uint64(f.modTime.UnixNano()))
	b = walkOrder.AppendUint32(b, uint32(f.mode))
	b = walkOrder.AppendUint32(b, f.modeBits)
	b = walkOrder.AppendUint32(b, f.winAttrs)
	var flags byte
	if f.owner != nil {
		flags |= 1
	}
	if f.placeholder {
		flags |= 2
	}
	if f.pathUsers != nil {
		flags |= 4
	}
	b = append(b, flags)
	if f.owner != nil {
		b = walkOrder.AppendUint64(b, uint64(f.owner.UID))
		b = walkOrder.AppendUint64(b, uint64(f.owner.GID))
	}
	if u := f.pathUsers; u != nil && u.Unknown {
		b = binary.AppendUvarint(b, 0)
	} else if u != nil {
		b = binary.AppendUvarint(b, 1+uint64(len(u.UIDs)))
		for _, uid := range u.UIDs {
			b = binary.AppendUvarint(b, uint64(uid))
		}
	}
	return append(b, slot[:n]...), nil
}

func decodeWalkRecord(b []byte) (backupFile, uint64, error) {
	var f backupFile
	for _, dst := range []*string{&f.snapshotPath, &f.sourcePath, &f.originalPath, &f.linkTarget, &f.kind} {
		field := walkKey(b)
		if field == nil || len(field) > walkPathLimit {
			return backupFile{}, 0, errInvalidWalkRecord
		}
		*dst = string(field)
		b = b[4+len(field):]
	}
	if len(b) < 38 {
		return backupFile{}, 0, errInvalidWalkRecord
	}
	seq := walkOrder.Uint64(b)
	f.size = int64(walkOrder.Uint64(b[8:]))
	f.modTime = time.Unix(0, int64(walkOrder.Uint64(b[16:])))
	f.mode = os.FileMode(walkOrder.Uint32(b[24:]))
	f.modeBits = walkOrder.Uint32(b[28:])
	f.winAttrs = walkOrder.Uint32(b[32:])
	flags := b[36]
	f.placeholder = flags&2 != 0
	b = b[37:]
	if flags&1 != 0 {
		if len(b) < 17 {
			return backupFile{}, 0, errInvalidWalkRecord
		}
		f.owner = &FileOwner{UID: int(walkOrder.Uint64(b)), GID: int(walkOrder.Uint64(b[8:]))}
		b = b[16:]
	}
	if flags&4 != 0 {
		count, n := binary.Uvarint(b)
		if n <= 0 || count > uint64(len(b)) {
			return backupFile{}, 0, errInvalidWalkRecord
		}
		b = b[n:]
		f.pathUsers = &PathUsers{Unknown: count == 0}
		if count > 0 {
			f.pathUsers.UIDs = make([]int, count-1)
		}
		for i := range f.pathUsers.UIDs {
			uid, n := binary.Uvarint(b)
			if n <= 0 {
				return backupFile{}, 0, errInvalidWalkRecord
			}
			f.pathUsers.UIDs[i], b = int(uid), b[n:]
		}
	}
	slot, n := binary.Varint(b)
	f.walkSlot = int(slot)
	if n <= 0 || n != len(b) || flags > 7 || slot < sdOverflow || int64(f.walkSlot) != slot {
		return backupFile{}, 0, errInvalidWalkRecord
	}
	return f, seq, nil
}
