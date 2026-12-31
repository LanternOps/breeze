package backup

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/linkcontent"
	"github.com/breeze-rmm/agent/internal/backup/literalpath"
)

// linkedRoot is a selected path that is itself a link to a folder: a symlink,
// or on Windows a junction or the mount point of a volume. The walk never
// follows it.
type linkedRoot struct {
	index      int    // in BackupConfig.Paths
	target     string // as recorded in the link, "" if unknown
	mountPoint bool
}

// linkedRootAt is the linkedRoot for a reparse point at a selected path.
func linkedRootAt(index int, sp skippedReparsePoint) linkedRoot {
	// A junction can name a folder on a volume in the same way
	// (`\\?\Volume{GUID}\folder`).
	_, folder, _ := strings.Cut(sp.target, "}")
	return linkedRoot{index, sp.target, sp.kind == reparseKindMountPoint && strings.Trim(folder, `\`) == ""}
}

// reportLinkedRoots puts the selected links whose folder is not in the backup
// on the job's Warning and in the agent log. Warning only, like
// reportSkippedReparsePoints: not to follow them is deliberate. selected are
// the live paths, also when the walk read a shadow copy. The backup need not
// hold the link either: a junction alone makes no snapshot.
func reportLinkedRoots(ctx context.Context, job *BackupJob, links []linkedRoot, selected, excludes []string) {
	if len(links) == 0 {
		return
	}
	// macOS can spell a folder on the way in another case than the disk. Only
	// Linux names are exact. Too many matches give a note too many, no less.
	excl := newExcludeMatcherForOS(excludes, runtime.GOOS != "linux")
	looks := pathLooks{ctx: ctx, seen: map[string]os.FileInfo{}}
	var folders, volumes linkcontent.Examples
	for _, l := range links {
		if ctx.Err() != nil {
			return
		}
		link := selected[l.index]
		place, err := folderBehind(link)
		if err == nil && (looks.selectedThrough(link, selected, excl) || looks.selectedAround(place, selected, excl)) {
			continue
		}
		if err != nil {
			place = l.target
		}
		switch {
		case l.mountPoint:
			volumes.Add(link + driveNote(place))
		case place == "":
			folders.Add(link)
		default:
			folders.Add(link + " (leads to " + place + ")")
		}
		log.Warn("selected path is a link to a folder, its content is not backed up", "jobId", job.ID, "path", link, "target", place, "mountPoint", l.mountPoint)
	}
	if ctx.Err() != nil {
		return // The looks ended early.
	}
	if folders.Count > 0 {
		appendWarning(job, fmt.Sprintf("%d selected path(s) are only links to a folder. The files behind them were not backed up. To back up those files, also select the folder the link leads to: %s", folders.Count, folders))
	}
	if volumes.Count > 0 {
		appendWarning(job, fmt.Sprintf("%d selected path(s) are only folders where a volume is mounted. The files on the volume were not backed up. To back up those files, select the volume by its drive letter. If it has none, assign one first: %s", volumes.Count, volumes))
	}
}

// driveNote names the drive letter of the volume whose root is at place.
func driveNote(place string) string {
	if drive := driveOf(place); drive != "" && strings.TrimRight(place[len(volumeName(place)):], `\`) == "" {
		return " (drive " + drive + ")"
	}
	return ""
}

var lookAt = literalpath.Lstat // for tests

// pathLooks looks at each path once. A look can wait for a share that does not
// answer, while the run holds its shadow copy.
type pathLooks struct {
	ctx  context.Context
	seen map[string]os.FileInfo
}

// at describes what stands at path itself. It is nil if that cannot be read,
// and once the run is cancelled.
func (l pathLooks) at(path string) os.FileInfo {
	path = filepath.Clean(path)
	info, ok := l.seen[path]
	if !ok && l.ctx.Err() == nil {
		// Windows reads the identity on the first comparison.
		if found, err := lookAt(path); err == nil && os.SameFile(found, found) {
			info = found
		}
		l.seen[path] = info
	}
	return info
}

// selectedAround reports whether the walk of a selected folder reaches the
// folder at place, a path without links. Folders are compared by identity,
// whatever the case, short name or way they are selected with.
func (l pathLooks) selectedAround(place string, selected []string, excl *excludeMatcher) bool {
	for dir := place; ; dir = filepath.Dir(dir) {
		here := l.at(dir)
		mounted := here != nil && !here.IsDir()
		if mounted {
			here, _ = literalpath.Stat(dir) // The volume mounted there can be selected in another way.
		}
		if here != nil && !excludedBelow(dir, place, excl) && slices.ContainsFunc(selected, func(path string) bool {
			if path == "" {
				return false
			}
			root := l.at(path) // Another link there would not be followed either.
			return root != nil && root.IsDir() && os.SameFile(root, here)
		}) {
			return true
		}
		// The walk of a folder further up does not enter a mounted volume.
		if mounted || dir == filepath.Dir(dir) {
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
func (l pathLooks) selectedThrough(link string, selected []string, excl *excludeMatcher) bool {
	self := l.at(link)
	if self == nil {
		return false
	}
	return slices.ContainsFunc(selected, func(path string) bool {
		info := l.at(path)
		if info == nil || !info.IsDir() && (!info.Mode().IsRegular() || excl.matches(filepath.Base(path))) {
			return false
		}
		for dir := filepath.Dir(filepath.Clean(path)); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
			if above := l.at(dir); above != nil && os.SameFile(self, above) {
				return true
			}
		}
		return false
	})
}
