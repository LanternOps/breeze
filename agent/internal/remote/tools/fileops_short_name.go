package tools

import (
	"path/filepath"
	"regexp"
	"strings"

	"github.com/breeze-rmm/agent/internal/wire"
)

// listedNameFunc is listedName. Variable allows test injection.
var listedNameFunc = listedName

var shortNamePattern = regexp.MustCompile(`~[0-9]`)

// refuseShortName refuses to write to path when its last part is only the short
// (8.3) name of an entry that the folder lists under another one. Windows opens
// "Report of the year.txt" for REPORT~1.TXT too, so a new file of that name
// would replace a file that nobody was asked about.
func refuseShortName(path string) error {
	name := strings.TrimRight(filepath.Base(path), ". ")
	if !shortNamePattern.MatchString(name) {
		return nil
	}
	listed, ok := listedNameFunc(path)
	if !ok || strings.EqualFold(listed, name) {
		return nil
	}
	return errorCodef(wire.ErrCodePathExists, "%s is the short name of another entry, %s; nothing was replaced", name, listed)
}
