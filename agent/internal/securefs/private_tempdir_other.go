//go:build !windows

package securefs

import "os"

// CreatePrivateTempDir creates an exclusive owner-only temporary directory.
// Windows supplies the equivalent access list at creation time.
func CreatePrivateTempDir(base, prefix string) (string, error) {
	return os.MkdirTemp(base, prefix)
}
