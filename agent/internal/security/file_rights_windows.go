//go:build windows

package security

import "os"

// A file created on Windows takes the access list of its folder, which is the
// access list a restored file is to have.
func rightsOf(os.FileInfo) fileRights { return fileRights{} }

func applyRights(*os.File, fileRights) error { return nil }
