// Package literalpath reads files and folders by the name a listing gave them.
//
// In an ordinary Windows path a component such as nul or com1.txt can open a
// device, and a dot or space at the end of a component is dropped. A real file
// can have such a name. Only a path that starts with \\?\ reaches it.
package literalpath

import (
	"errors"
	"io/fs"
	"os"
	"runtime"
	"slices"
	"strings"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// For returns the form of path for a system call. It is path itself, except on
// Windows for an absolute path with a name that Windows would change. Never
// show or record the result.
func For(path string) string { return form(path, runtime.GOOS == "windows") }

func form(path string, windows bool) string {
	if !windows || len(path) < 3 {
		return path
	}
	parts := strings.Split(strings.ReplaceAll(path, "/", `\`), `\`)
	var root string
	switch {
	case len(parts[0]) == 2 && parts[0][1] == ':' && len(parts) > 1:
		root, parts = `\\?\`+parts[0], parts[1:]
	case len(parts) > 4 && parts[0] == "" && parts[1] == "" && !slices.Contains([]string{"", ".", "?"}, parts[2]) && parts[3] != "":
		root, parts = `\\?\UNC\`+parts[2]+`\`+parts[3], parts[4:]
	default:
		return path // relative, or \\?\ and \\.\ already
	}
	// Windows takes a literal path as it is, so resolve what it would resolve.
	var names []string
	for _, name := range parts {
		switch name {
		case "", ".":
		case "..":
			names = names[:max(len(names)-1, 0)]
		default:
			names = append(names, name)
		}
	}
	if !slices.ContainsFunc(names, changed) {
		return path
	}
	return root + `\` + strings.Join(names, `\`)
}

// changed reports whether Windows takes name for something else.
func changed(name string) bool {
	return strings.TrimRight(name, ". ") != name || securefs.IsWindowsDeviceName(name)
}

// Open is os.Open. The file and its errors have the ordinary name.
func Open(path string) (*os.File, error) {
	name := For(path)
	if name == path {
		return os.Open(path)
	}
	return openLiteral(name, path)
}

// Stat is os.Stat.
func Stat(path string) (fs.FileInfo, error) { return named(path, os.Stat) }

// Lstat is os.Lstat.
func Lstat(path string) (fs.FileInfo, error) { return named(path, os.Lstat) }

// Readlink is os.Readlink.
func Readlink(path string) (string, error) { return named(path, os.Readlink) }

func named[T any](path string, call func(string) (T, error)) (T, error) {
	name := For(path)
	result, err := call(name)
	if e, ok := errors.AsType[*fs.PathError](err); ok && name != path {
		err = &fs.PathError{Op: e.Op, Path: path, Err: e.Err}
	}
	return result, err
}
