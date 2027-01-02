//go:build !windows

package hwhealth

import (
	"io/fs"
	"os/exec"
	"path/filepath"
)

// locateTool and holdTool accept any program here: only Windows checks who can
// change a tool.
var (
	locateTool = func(place toolPlace) (string, error) {
		path, err := exec.LookPath(filepath.Join(place.dir, place.name))
		if err != nil {
			return "", fs.ErrNotExist
		}
		return path, nil
	}
	holdTool = func(path string) (heldProgram, error) { return heldProgram{path: path}, nil }
)

// toolPlaces lists the names without a folder, which exec.LookPath looks for
// in PATH, and then every name in dirs.
func toolPlaces(names, dirs []string) []toolPlace {
	places := []toolPlace{}
	for _, name := range names {
		places = append(places, toolPlace{"", name, false})
	}
	for _, dir := range dirs {
		for _, name := range names {
			places = append(places, toolPlace{dir, name, false})
		}
	}
	return places
}
