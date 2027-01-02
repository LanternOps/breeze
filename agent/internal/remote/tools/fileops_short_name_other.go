//go:build !windows

package tools

// listedName: only Windows gives an entry a second, short name.
func listedName(string) (string, bool) { return "", false }
