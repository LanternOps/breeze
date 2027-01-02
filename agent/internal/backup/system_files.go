package backup

import (
	"slices"
	"strings"
)

// neverBackedUp reports a file that Windows keeps at the root of a volume for
// itself: the storage of its shadow copies, which nobody can read, and its
// memory files, which are useless in a restore. No policy selects them. name
// is absolute, live or below a shadow copy device; off Windows nothing matches.
// Unlike an exclusion this is not part of the selection, so no fingerprint or
// identity may include it: a running series would start again.
func neverBackedUp(name string) bool {
	rest := ""
	if n := len(shadowDevicePrefix); len(name) > n && strings.EqualFold(name[:n], shadowDevicePrefix) {
		if i := strings.IndexAny(name[n:], `\/`); i >= 0 {
			rest = name[n+i:]
		}
	} else if driveOf(name) != "" {
		rest = name[len(volumeName(name)):]
	}
	if rest == "" || rest[0] != '\\' && rest[0] != '/' {
		return false
	}
	switch parts := strings.FieldsFunc(rest, func(r rune) bool { return r == '\\' || r == '/' }); len(parts) {
	case 1:
		return slices.Contains([]string{"pagefile.sys", "hiberfil.sys", "swapfile.sys"}, strings.ToLower(parts[0]))
	case 2:
		return strings.EqualFold(parts[0], "System Volume Information") &&
			strings.Contains(strings.ToLower(parts[1]), "{3808876b-c176-4e48-b7ae-04046e6cc752}")
	}
	return false
}
