//go:build !windows

package bmr

// What differs on Windows (link_kind_windows.go). Vars for tests.
var (
	linkOpensFolder = func(string) bool { return true }
	symlinkFolderFn = func(target, path string) error { return symlinkFile(target, path) }
	longNames       = func(path string) string { return path }
)
