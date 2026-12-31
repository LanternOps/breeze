//go:build !windows

package backup

import "testing"

func makeCaseSensitiveDir(*testing.T) string { return "" }
