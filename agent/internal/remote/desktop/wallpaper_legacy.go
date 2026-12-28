package desktop

import "strings"

// legacyWallpaperScope is where the wallpaper named by a record written
// before #13043 may live for the starting user to adopt that record.
type legacyWallpaperScope struct {
	// profileDir is the starting user's own profile directory; "" when it
	// cannot be established, and then nothing in a profile is adopted.
	profileDir string
	// sharedDirs are system locations every user of the machine reads: the
	// Windows directory, home of the stock wallpapers (%SystemRoot%\Web).
	sharedDirs []string
	// resolve follows links to the final path (filepath.EvalSymlinks on
	// Windows); nil compares paths as spelled. A wallpaper path it cannot
	// resolve is not adopted.
	resolve func(string) (string, error)
}

// wallpaperLegacyScope reports the legacyWallpaperScope for the user whose
// SID is owner. Swapped in tests.
var wallpaperLegacyScope = platformWallpaperLegacyScope

// legacyWallpaperPathAdoptable decides whether a legacy record's wallpaper
// path is the starting user's (#13043), and says why. Pure, so it is tested
// on every platform. An empty path is the solid-colour desktop: restoring it
// reads no file, so it is adopted. Otherwise the path must be an absolute
// local Windows path, must resolve, and must then lie strictly inside the
// user's profile or a shared directory, compared segment by segment and
// case-insensitively.
func legacyWallpaperPathAdoptable(path string, scope legacyWallpaperScope) (bool, string) {
	if path == "" {
		return true, "the desktop had no wallpaper image (a solid colour)"
	}
	if _, ok := windowsPathKey(path); !ok {
		return false, "the wallpaper path is not an absolute local path"
	}
	resolved := path
	if scope.resolve != nil {
		r, err := scope.resolve(path)
		if err != nil {
			return false, "the wallpaper path cannot be resolved: " + err.Error()
		}
		resolved = r
	}
	target, ok := windowsPathKey(resolved)
	if !ok {
		return false, "the wallpaper path does not resolve to an absolute local path"
	}
	if root, ok := scope.rootKey(scope.profileDir); ok && windowsPathWithin(target, root) {
		return true, "the wallpaper is in this user's profile"
	}
	for _, dir := range scope.sharedDirs {
		if root, ok := scope.rootKey(dir); ok && windowsPathWithin(target, root) {
			return true, "the wallpaper is in a shared system location"
		}
	}
	return false, "the wallpaper is outside this user's profile and the Windows directory"
}

// rootKey is the comparison key of a directory a wallpaper may lie in,
// resolved like the wallpaper path when it can be. A directory that is empty
// or not an absolute local path contains nothing.
func (s legacyWallpaperScope) rootKey(dir string) ([]string, bool) {
	if dir == "" {
		return nil, false
	}
	if s.resolve != nil {
		if r, err := s.resolve(dir); err == nil {
			dir = r
		}
	}
	return windowsPathKey(dir)
}

// windowsPathKey cleans an absolute local Windows path (`C:\...`, either
// separator) into upper-cased segments for comparison: empty and `.`
// segments dropped, `..` applied (never above the drive root, as Windows
// does). It refuses anything else (relative, drive-relative, UNC and `\\?\`
// paths) and any segment Windows would read differently from how it is
// spelled (trailing dots or spaces, which Windows strips, so `.. ` is a
// parent) or that names no plain file (`:` streams, wildcards, control
// characters): such a path is never taken to be inside a directory.
//
// Upper-casing, not Unicode case folding, matches how NTFS compares names:
// two names that fold together but upper-case apart (KELVIN SIGN and k) are
// different directories there, and upper-casing keeps them apart.
func windowsPathKey(p string) ([]string, bool) {
	p = strings.ReplaceAll(p, "/", `\`)
	if len(p) < 3 || !isASCIILetter(p[0]) || p[1] != ':' || p[2] != '\\' {
		return nil, false
	}
	key := []string{strings.ToUpper(p[:2])}
	for seg := range strings.SplitSeq(p[3:], `\`) {
		switch seg {
		case "", ".":
			continue
		case "..":
			if len(key) > 1 {
				key = key[:len(key)-1]
			}
			continue
		}
		if !plainWindowsPathSegment(seg) {
			return nil, false
		}
		key = append(key, strings.ToUpper(seg))
	}
	return key, true
}

func isASCIILetter(c byte) bool {
	return ('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z')
}

func plainWindowsPathSegment(seg string) bool {
	if strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") {
		return false
	}
	for _, r := range seg {
		if r < 0x20 || strings.ContainsRune(`<>:"|?*`, r) {
			return false
		}
	}
	return true
}

// windowsPathWithin reports whether path lies strictly inside root, both
// windowsPathKey keys: `C:\Users\ann` contains `C:\Users\ann\a.jpg` but not
// `C:\Users\anna\a.jpg`, nor itself.
func windowsPathWithin(path, root []string) bool {
	if len(path) <= len(root) {
		return false
	}
	for i, seg := range root {
		if path[i] != seg {
			return false
		}
	}
	return true
}
