package backup

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"

	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
)

// linkedRoot is a selected path that is itself a link to a folder: a symlink,
// or a junction on Windows. The walk records the link and never follows it.
type linkedRoot struct {
	index  int    // in BackupConfig.Paths
	target string // as recorded in the link
}

// reportLinkedRoots puts the selected links whose folder is not in the backup
// on the job's Warning and in the agent log. Warning only, like
// reportSkippedReparsePoints: not to follow them is deliberate. selected are
// the live paths, also when the walk read a shadow copy.
func reportLinkedRoots(job *BackupJob, links []linkedRoot, selected, excludes []string) {
	if len(links) == 0 {
		return
	}
	// macOS can spell a folder on the way in another case than the disk. Only
	// Linux names are exact. Too many matches give a note too many, no less.
	excl := newExcludeMatcherForOS(excludes, runtime.GOOS != "linux")
	var noted linkcontent.Examples
	for _, l := range links {
		link := selected[l.index]
		place, err := folderBehind(link)
		if err == nil && (selectedThrough(link, selected, excl) || selectedAround(place, selected, excl)) {
			continue
		}
		if err != nil {
			place = l.target
		}
		noted.Add(link + " (leads to " + place + ")")
		log.Warn("selected path is a link to a folder, its content is not backed up", "jobId", job.ID, "path", link, "target", place)
	}
	if noted.Count > 0 {
		appendWarning(job, fmt.Sprintf("%d selected path(s) are only links to a folder. The backup holds the link, not the files behind it. To back up those files, also select the folder the link leads to: %s", noted.Count, noted))
	}
}

// selectedAround reports whether the walk of a selected folder reaches the
// folder at place, a path without links. Folders are compared by identity,
// whatever the case, short name or way they are selected with.
func selectedAround(place string, selected []string, excl *excludeMatcher) bool {
	roots := make([]os.FileInfo, 0, len(selected))
	for _, path := range selected {
		if info, err := os.Lstat(filepath.Clean(path)); path != "" && err == nil && info.IsDir() {
			roots = append(roots, info) // Another link would not be followed either.
		}
	}
	for dir := place; ; dir = filepath.Dir(dir) {
		if info, err := os.Lstat(dir); err == nil && !excludedBelow(dir, place, excl) &&
			slices.ContainsFunc(roots, func(root os.FileInfo) bool { return os.SameFile(root, info) }) {
			return true
		}
		if dir == filepath.Dir(dir) {
			return false
		}
	}
}

// excludedBelow reports whether a walk of root leaves out the folder at place,
// or one on the way there.
func excludedBelow(root, place string, excl *excludeMatcher) bool {
	rel, err := filepath.Rel(root, place)
	if err != nil {
		return true
	}
	for ; rel != "."; rel = filepath.Dir(rel) {
		if excl.matches(filepath.ToSlash(rel)) {
			return true
		}
	}
	return false
}

// selectedThrough reports whether something below link is selected by the
// path that leads through it (`docs\sub` beside `docs`).
func selectedThrough(link string, selected []string, excl *excludeMatcher) bool {
	self, err := os.Lstat(filepath.Clean(link))
	if err != nil {
		return false
	}
	return slices.ContainsFunc(selected, func(path string) bool {
		path = filepath.Clean(path)
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() && (!info.Mode().IsRegular() || excl.matches(filepath.Base(path))) {
			return false
		}
		for dir := filepath.Dir(path); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
			if above, err := os.Lstat(dir); err == nil && os.SameFile(self, above) {
				return true
			}
		}
		return false
	})
}
