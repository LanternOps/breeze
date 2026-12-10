package agentfile

// The Windows rule on who may change a file, kept platform-neutral so it can
// be tested with fabricated access lists.

const (
	aceAllowed     = 0x00
	aceDenied      = 0x01
	aceInheritOnly = 0x08

	// writeAccess is every right that lets an account change a file or a
	// folder, its content or its security: write or append data (add a file
	// or a folder), write extended attributes, delete an entry, write
	// attributes, DELETE (also needed to rename), WRITE_DAC, WRITE_OWNER,
	// MAXIMUM_ALLOWED, GENERIC_ALL and GENERIC_WRITE.
	writeAccess uint32 = 0x00000002 | 0x00000004 | 0x00000010 | 0x00000040 |
		0x00000100 | 0x00010000 | 0x00040000 | 0x00080000 | 0x02000000 |
		0x10000000 | 0x40000000
)

// aclEntry is one entry of a Windows access list.
type aclEntry struct {
	Type  uint8
	Flags uint8
	Mask  uint32
	SID   string
}

// securityInfo is a file's or folder's owner and access list, read from its
// handle.
type securityInfo struct {
	Owner       string
	DACLPresent bool
	Entries     []aclEntry
}

func isDenyEntry(t uint8) bool {
	switch t {
	case aceDenied, 0x06, 0x0A, 0x0C: // denied, denied object, denied callback (object)
		return true
	}
	return false
}

// checkWriters refuses an object whose owner is not trusted, that has no
// access list (which grants everyone full access), or whose access list lets
// an account that is not trusted write, delete, rename it or change its
// security. Entries that only pass to children, and deny entries, are
// ignored; an allow entry of a kind this rule does not read is refused.
func checkWriters(path string, sec securityInfo, trusted func(sid string) bool) error {
	if !trusted(sec.Owner) {
		return refuse(path, "owned by %s", sec.Owner)
	}
	if !sec.DACLPresent {
		return refuse(path, "no access list, so every account may change it")
	}
	for _, e := range sec.Entries {
		if e.Flags&aceInheritOnly != 0 || isDenyEntry(e.Type) {
			continue
		}
		if e.Type != aceAllowed {
			return refuse(path, "access list entry of kind 0x%02x", e.Type)
		}
		if !trusted(e.SID) && e.Mask&writeAccess != 0 {
			return refuse(path, "%s may change it (access 0x%08x)", e.SID, e.Mask&writeAccess)
		}
	}
	return nil
}

const (
	reparseNameSurrogate = 0x20000000 // the kind redirects to another name
	reparseTagWOF        = 0x80000017 // compressed in place by the operating system
)

// reparseKindAccepted decides about a file that carries a reparse point.
// Links, junctions and mount points (every kind that redirects to another
// name) are refused. A file the operating system compressed in place (the
// compact command, Compact OS) holds its own bytes and is read through. Every
// other kind is refused: none is expected on these files (deduplication does
// not run on the system volume, cloud placeholders exist only under a sync
// folder), and an unknown kind may redirect or withhold the bytes.
func reparseKindAccepted(path string, tag uint32) error {
	switch {
	case tag&reparseNameSurrogate != 0:
		return refuse(path, "a link (reparse kind 0x%08x)", tag)
	case tag == reparseTagWOF:
		return nil
	default:
		return refuse(path, "reparse point of kind 0x%08x", tag)
	}
}
