//go:build !windows

package backup

import "testing"

// chmod 0 already denies the listing here.
func denyListing(*testing.T, string) {}
