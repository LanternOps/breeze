//go:build windows

package sessionbroker

import "os"

// dirOwnedByCurrentUser is not used on Windows, which reads no breeze group
// list file; it accepts so the untagged loader compiles there.
func dirOwnedByCurrentUser(os.FileInfo) bool { return true }
