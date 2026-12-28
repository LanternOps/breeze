package backup

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strings"
)

const (
	maxSDSlots = 65536
	maxSDBytes = 32 << 20
	sdOverflow = -1
	// A private walk value shorter than a Windows descriptor header.
	overflowRecord = "\x00BreezeSDLimit"
)

// sdTable deduplicates NTFS security-descriptor byte blobs by content hash
// and assigns each a stable 1-based slot, mirroring SnapshotFile.SDIndex's
// "0 = unknown/none" convention (Part 0 Global Constraints "NTFS security
// descriptors"). One table is built per snapshot run (see
// createSnapshotWithProgress in snapshot.go) and encoded once into
// Snapshot.SecurityDescriptors when the run finishes — see (*sdTable).encoded.
type sdTable struct {
	shareWalkBlobs bool
	bySum          map[[sha256.Size]byte]int
	blobs          [][]byte
	rawBytes       int
	bounded        bool
	overflow       int // Nonzero only when a descriptor was actually refused or marked.
}

func newSDTable() *sdTable {
	return &sdTable{bySum: make(map[[sha256.Size]byte]int)}
}

// A sorted walk resolves slots to immutable, table-owned bytes. Reuse those
// bytes while assigning new slots in manifest order. The live collector can
// supply caller-owned buffers, so keep copying them as before.
func (w *walkSink) snapshotSDTable() *sdTable {
	t := newSDTable()
	t.shareWalkBlobs = w.sorted != nil
	return t
}

// Snapshot assembly receives already admitted walk values. Only file walks
// and file checkpoint merges enforce a budget. Whole-machine runs do not.
func newFileSDTable() *sdTable {
	t := newSDTable()
	t.bounded = true
	return t
}

// index returns sd's 1-based slot, assigning a new one the first time a
// given byte sequence is seen. An empty/nil sd returns 0 — "no security
// descriptor was captured for this entry" — which is also what every entry
// from a manifest written before this feature existed implicitly means,
// keeping the SDIndex field's zero value backward-compatible by
// construction (never a valid slot).
func (t *sdTable) index(sd []byte) int {
	if len(sd) == 0 {
		return 0
	}
	if string(sd) == overflowRecord {
		t.overflow++
		return sdOverflow
	}
	sum := sha256.Sum256(sd)
	if i, ok := t.bySum[sum]; ok {
		return i
	}
	// Bound both lookup overhead and payload. At 512 bytes per distinct
	// descriptor these limits coincide. Existing slots remain usable even
	// at capacity. Older readers treat negative slots as missing.
	if t.bounded && (len(t.blobs) >= maxSDSlots || len(sd) > maxSDBytes-t.rawBytes) {
		t.overflow++
		return sdOverflow
	}
	t.rawBytes += len(sd)
	if !t.shareWalkBlobs {
		sd = append([]byte(nil), sd...)
	}
	t.blobs = append(t.blobs, sd)
	i := len(t.blobs)
	t.bySum[sum] = i
	return i
}

// SECURITY_INFORMATION bits (winnt.h) and SECURITY_DESCRIPTOR_CONTROL bits.
const (
	ownerSecurityInformation = 0x00000001
	groupSecurityInformation = 0x00000002
	daclSecurityInformation  = 0x00000004
	saclSecurityInformation  = 0x00000008
	seDACLPresent            = 0x0004
	seSACLPresent            = 0x0010
	seSelfRelative           = 0x8000
)

// securityInfoForSD returns the SECURITY_INFORMATION mask applySecurity
// must request for a captured self-relative descriptor: only the components
// the descriptor actually carries (requesting OWNER with a zero owner
// offset would clear the owner), and the SACL only when this process holds
// SeSecurityPrivilege (requesting SACL without it fails the whole call).
// Anything that is not a self-relative SECURITY_DESCRIPTOR_RELATIVE
// (20-byte header, SE_SELF_RELATIVE set) is refused.
func securityInfoForSD(sd []byte, haveSACLPrivilege bool) (uint32, error) {
	if len(sd) < 20 {
		return 0, fmt.Errorf("security descriptor is %d bytes, shorter than its 20-byte header", len(sd))
	}
	control := uint16(sd[2]) | uint16(sd[3])<<8
	if control&seSelfRelative == 0 {
		return 0, fmt.Errorf("security descriptor is not self-relative (control %#04x)", control)
	}
	off := func(i int) uint32 {
		return uint32(sd[i]) | uint32(sd[i+1])<<8 | uint32(sd[i+2])<<16 | uint32(sd[i+3])<<24
	}
	var info uint32
	if off(4) != 0 {
		info |= ownerSecurityInformation
	}
	if off(8) != 0 {
		info |= groupSecurityInformation
	}
	if control&seDACLPresent != 0 {
		info |= daclSecurityInformation
	}
	if control&seSACLPresent != 0 && haveSACLPrivilege {
		info |= saclSecurityInformation
	}
	return info, nil
}

// encoded returns the table's contents as base64 strings, in insertion
// (slot) order, for Snapshot.SecurityDescriptors. nil (not an empty slice)
// when the table is empty, so json's omitempty on that field actually omits
// it — a manifest with no captured security descriptors stays
// byte-identical to one written before this feature existed.
func (t *sdTable) encoded() []string {
	if len(t.blobs) == 0 {
		return nil
	}
	out := make([]string, len(t.blobs))
	for i, b := range t.blobs {
		out[i] = base64.StdEncoding.EncodeToString(b)
	}
	return out
}

const permissionLogLimit = 10

type permissionFailures struct {
	count int
	first string
}

func (p *permissionFailures) record(message, path string, err error) {
	p.count++
	if p.count == 1 {
		p.first = path + ": " + err.Error()
	}
	if p.count <= permissionLogLimit {
		log.Warn(message, "path", path, "error", err)
	}
}

func (p permissionFailures) summarize(action string) {
	if n := p.count - permissionLogLimit; n > 0 {
		log.Warn(fmt.Sprintf("%d additional permission %s failures. See the first %d items above.", n, action, permissionLogLimit))
	}
}

type permissionReport struct {
	reads                   permissionFailures
	folders                 int // folders listed, but gone when their own entry was due
	missing, overflow, kept int
	earlier                 bool
	rejected                int
}

// Count only published entries. A walk can include pending files, skipped
// uploads and covered paths that do not appear in this snapshot.
func (r *permissionReport) countMissing(f SnapshotFile) {
	if !f.HasContent() && f.Kind != KindDir {
		return
	}
	switch f.SDIndex {
	case 0:
		r.missing++
	case sdOverflow:
		r.overflow++
	}
}

func itemCount(n int) string {
	if n == 1 {
		return "1 item"
	}
	return fmt.Sprintf("%d items", n)
}

func (r permissionReport) warning() string {
	var parts []string
	if r.missing == 1 {
		parts = append(parts, "1 item was saved without its permissions.")
	} else if r.missing > 1 {
		parts = append(parts, itemCount(r.missing)+" were saved without their permissions.")
	}
	if r.missing > 0 {
		if r.earlier {
			parts = append(parts, "The earlier backup did not contain permissions for some items.")
		}
		parts = append(parts, "These items will inherit permissions from the folder they are restored into. Review access after restore.")
	}
	if r.overflow > 0 {
		parts = append(parts, fmt.Sprintf("The backup permission table limit affected %s. Restore with this Windows agent or a newer one to restrict access to SYSTEM and Administrators. Older agents let these items inherit permissions from the restore folder. Review access before sharing.", itemCount(r.overflow)))
	}
	if r.kept > 0 {
		if r.kept == 1 {
			parts = append(parts, "1 item kept its earlier permissions.")
		} else {
			parts = append(parts, itemCount(r.kept)+" kept their earlier permissions.")
		}
		if r.rejected > 0 && r.overflow == 0 {
			parts = append(parts, "Breeze reached the backup permission table limit.")
		}
		parts = append(parts, "Review access after restore.")
	}
	if r.reads.count > 0 {
		parts = append(parts, fmt.Sprintf("Windows refused to read permissions for %s during the scan (first: %s).", itemCount(r.reads.count), r.reads.first))
	}
	return strings.Join(parts, " ")
}

// Windows needs the corresponding AUTO_INHERIT_REQ bit to retain
// AUTO_INHERITED when setting an ACL. Also request an explicitly unprotected
// DACL when both stored flags are clear. Leave protection and the other
// components alone, including any SACL omitted by the restore policy.
func restoreInheritanceControl(control uint16, info uint32) uint16 {
	const (
		daclRequest   = 0x0100
		saclRequest   = 0x0200
		daclInherited = 0x0400
		saclInherited = 0x0800
		daclProtected = 0x1000
	)
	if info&daclSecurityInformation != 0 && (control&daclInherited != 0 || control&daclProtected == 0) {
		control |= daclRequest
	}
	if info&saclSecurityInformation != 0 && control&saclInherited != 0 {
		control |= saclRequest
	}
	return control
}
