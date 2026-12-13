//go:build windows

package sessionbroker

import "os"

// fileOwnedByCurrentUser is not used on Windows, which keeps no breeze group
// record; it accepts so the untagged record code compiles there.
func fileOwnedByCurrentUser(os.FileInfo) bool { return true }
