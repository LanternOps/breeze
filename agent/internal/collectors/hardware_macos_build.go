package collectors

import (
	"log/slog"
	"strings"
)

// macOSBuild returns the macOS build number (e.g. "23G93") from the output of
// `sw_vers -buildVersion`, or "" when it cannot be read. It never falls back to
// the Darwin kernel version.
func macOSBuild(swVers func() ([]byte, error)) string {
	out, err := swVers()
	if err != nil {
		slog.Warn("sw_vers -buildVersion failed", "error", err.Error())
		return ""
	}
	return truncateCollectorString(strings.TrimSpace(string(out)))
}
