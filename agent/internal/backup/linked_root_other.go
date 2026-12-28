//go:build !windows

package backup

import "path/filepath"

// folderBehind returns the folder that the link at path leads to, by a path
// without links.
func folderBehind(path string) (string, error) { return filepath.EvalSymlinks(path) }
