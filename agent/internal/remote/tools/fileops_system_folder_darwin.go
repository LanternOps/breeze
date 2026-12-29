//go:build darwin

package tools

import "strings"

// systemFolderName spells out the three folders that macOS itself keeps as
// links on its read-only system volume: /tmp, /var and /etc are /private/tmp,
// /private/var and /private/etc. Any other path is returned unchanged.
func systemFolderName(p string) string {
	for _, dir := range []string{"/tmp", "/var", "/etc"} {
		if p == dir || strings.HasPrefix(p, dir+"/") {
			return "/private" + p
		}
	}
	return p
}
