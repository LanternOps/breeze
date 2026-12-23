//go:build !windows

package bmr

// linkOpensFolder reports whether names below the symlink at path can be
// opened once it leads to a folder.
func linkOpensFolder(string) bool { return true }
