package backup

import "strings"

// walkRoots turns the configured backup paths into the roots a pass walks:
// through the shadow copy where there is one, otherwise the live path. Every
// reader of BackupConfig.Paths that touches the disk or compares file names
// goes through here, so all of them agree on what a selection covers. unmapped
// is rewritePathsForVSS's list of the paths read live.
//
// The backup identity and the journal name are NOT built from the result.
// They stay on the configured strings: a different identity makes the next run
// upload everything again.
func walkRoots(paths []string, shadowPaths map[string]string) (roots []string, unmapped []int) {
	roots, unmapped = rewritePathsForVSS(paths, shadowPaths, noStagingIdx)
	for _, i := range unmapped {
		roots[i] = driveRoot(roots[i])
	}
	return roots, unmapped
}

// driveRoot spells a bare drive letter (`C:`, `\\?\C:`) as the root of that
// drive. Windows reads `C:` as the current directory of the process on C:,
// for the service normally System32, so walking it as written backed up one
// folder and reported success (#13810). Through a shadow copy the same
// selection always covered the drive. Any other path is returned as it is,
// including `C:foo`, which names a folder below the current directory.
func driveRoot(p string) string {
	if driveOf(p) == "" || len(volumeName(p)) != len(p) {
		return p
	}
	return p + `\`
}

// driveOf returns the drive letter volume (`C:`) a path starts with, also
// behind a local device prefix such as `\\?\`, or "" for a share, a volume
// GUID and every path off Windows.
func driveOf(p string) string {
	vol := volumeName(p)
	switch {
	case len(vol) == 6 && (vol[2] == '?' || vol[2] == '.'):
		vol = vol[4:]
	case len(vol) != 2:
		return ""
	}
	if letter := vol[0] | 0x20; vol[1] != ':' || letter < 'a' || letter > 'z' {
		return ""
	}
	return vol
}

// withDeviceForms adds, for every root written with a device prefix, the
// excluded folders of its drive in the same spelling. The walk of `\\?\C:\`
// visits `\\?\C:\ProgramData\...`, which no comparison relates to the
// `C:\ProgramData\...` the agent knows its own folders by.
func withDeviceForms(dirs, roots []string) []string {
	added := map[string]bool{}
	out := dirs
	for _, root := range roots {
		drive := driveOf(root)
		prefix := strings.TrimSuffix(volumeName(root), drive)
		if drive == "" || prefix == "" || added[prefix+foldVolumeKey(drive)] {
			continue
		}
		added[prefix+foldVolumeKey(drive)] = true
		for _, dir := range dirs {
			if vol := volumeName(dir); foldVolumeKey(vol) == foldVolumeKey(drive) {
				out = append(out, prefix+dir)
			}
		}
	}
	return out
}
