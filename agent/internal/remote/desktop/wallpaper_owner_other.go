//go:build !windows

package desktop

// platformWallpaperRecordOwner: off Windows the record has no owner and every
// process recovers it (on macOS the per-user split is the state dir, #10870).
func platformWallpaperRecordOwner() (string, bool) {
	return "", true
}

// platformWallpaperLegacyScope: off Windows no record has an owner, so none
// is adopted and nothing is in scope.
func platformWallpaperLegacyScope(string) legacyWallpaperScope {
	return legacyWallpaperScope{}
}
