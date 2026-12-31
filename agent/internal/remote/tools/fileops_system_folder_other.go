//go:build !darwin

package tools

// systemFolderName is for macOS; other systems have no such names.
func systemFolderName(p string) string { return p }
