// Package macosrelease tells a macOS major upgrade from an update within the
// installed release (#13080).
package macosrelease

import (
	"regexp"
	"strconv"
	"strings"
)

var versionPattern = regexp.MustCompile(`\d+(?:\.\d+)*`)

// release returns the release a macOS version belongs to: the first number
// from macOS 11 on ("15.7.1" -> 15.0), and the first two before it, when the
// second number was the release ("10.15.7" -> 10.15). ok is false when version
// has no number.
func release(version string) (major, minor int, ok bool) {
	parts := strings.Split(versionPattern.FindString(strings.TrimSpace(version)), ".")
	major, err := strconv.Atoi(parts[0])
	if err != nil {
		return 0, 0, false
	}
	if major == 10 && len(parts) > 1 {
		if minor, err = strconv.Atoi(parts[1]); err != nil {
			return 0, 0, false
		}
	}
	return major, minor, true
}

// IsMajorUpgrade reports whether a softwareupdate entry offers a newer
// macOS release than the one installed: "macOS Tahoe 26.1" on a Mac running
// 15.7 is, "macOS Sequoia 15.7.2" on the same Mac is not (#13080).
//
// Only entries titled "macOS …" / "Mac OS X …" count. The offered version is
// the entry's Version, or the first version in its title when Version is
// empty. When either version cannot be read the answer is false, so the update
// keeps the category it had before.
//
// An installed version of 10.16 is treated as unknown: with
// SYSTEM_VERSION_COMPAT set, sw_vers reports 10.16 on macOS 11 and later, so
// the real release cannot be told and every macOS update (a Sequoia point
// release included) would otherwise look like a major upgrade.
func IsMajorUpgrade(title, offeredVersion, installedVersion string) bool {
	lower := strings.ToLower(strings.TrimSpace(title))
	if !strings.HasPrefix(lower, "macos") && !strings.HasPrefix(lower, "mac os x") {
		return false
	}
	if strings.TrimSpace(offeredVersion) == "" {
		offeredVersion = versionPattern.FindString(title)
	}
	offMajor, offMinor, ok := release(offeredVersion)
	if !ok {
		return false
	}
	curMajor, curMinor, ok := release(installedVersion)
	if !ok || (curMajor == 10 && curMinor == 16) {
		return false
	}
	if offMajor != curMajor {
		return offMajor > curMajor
	}
	return offMinor > curMinor
}
