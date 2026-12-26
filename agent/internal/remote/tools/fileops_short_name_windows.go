//go:build windows

package tools

import (
	"strings"

	"golang.org/x/sys/windows"
)

// listedName returns the name under which the folder lists the entry that path
// reaches, which for a short name is the long one.
func listedName(path string) (string, bool) {
	if strings.ContainsAny(path, "*?") {
		return "", false // FindFirstFile would take these as a pattern.
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", false
	}
	var data windows.Win32finddata
	h, err := windows.FindFirstFile(name, &data)
	if err != nil {
		return "", false
	}
	_ = windows.FindClose(h)
	return windows.UTF16ToString(data.FileName[:]), true
}
