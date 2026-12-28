package backup

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"testing"
)

// Shadow only the oracle's filepath import so injected listings can use
// fs.WalkDir without changing the frozen collector body.
type oraclePaths struct {
	Base, Dir, ToSlash func(string) string
	Join               func(...string) string
	Rel                func(string, string) (string, error)
	WalkDir            func(string, fs.WalkDirFunc) error
}

func (m *BackupManager) referenceCollect(ctx context.Context, paths []string, excl *excludeMatcher, journalDirs []string) ([]backupFile, *reparseSkips, error) {
	files, skips, err := m.referenceWalk(ctx, paths, excl, journalDirs, oracleFilepath(filepath.WalkDir))
	// The frozen walker produced bare-metal placeholders for every selection.
	if !m.config.SystemStateEnabled {
		files = slices.DeleteFunc(files, func(f backupFile) bool { return f.placeholder })
	}
	return files, skips, err
}

func oracleFilepath(walk func(string, fs.WalkDirFunc) error) oraclePaths {
	return oraclePaths{filepath.Base, filepath.Dir, filepath.ToSlash, filepath.Join, filepath.Rel, walk}
}

// Frozen pre-H1 walker. Keep independent of the streaming implementation.
func (m *BackupManager) referenceWalk(ctx context.Context, paths []string, excl *excludeMatcher, journalDirs []string, filepath oraclePaths) ([]backupFile, *reparseSkips, error) {
	skips := newReparseSkips()
	release := m.enterBackupWalk()
	defer release()
	var files []backupFile
	var errs []error
	seen := make(map[string]struct{})

	for idx, root := range paths {
		if err := ctx.Err(); err != nil {
			return files, skips, errBackupStopped
		}
		if root == "" {
			errs = append(errs, fmt.Errorf("backup path at index %d is empty", idx))
			continue
		}
		cleanRoot := cleanBackupRoot(root)
		info, err := os.Stat(cleanRoot)
		if err != nil {
			errs = append(errs, fmt.Errorf("failed to stat backup path %s: %w", cleanRoot, err))
			continue
		}

		rootLabel := fmt.Sprintf("path_%d", idx)
		if !info.IsDir() {
			if sp, skip := skipBackupDataFile(cleanRoot, info); skip {
				if sp.kind == reparseKindNotLocal {
					skips.addNotLocal(sp)
				} else if sp.kind != "" {
					skips.add(sp)
				}
				continue
			}
			relPath := filepath.Base(cleanRoot)
			if excl.matches(relPath) || isWithinAnyDir(cleanRoot, journalDirs) {
				continue
			}
			snapshotPath := filepath.ToSlash(filepath.Join(rootLabel, relPath))
			if _, exists := seen[snapshotPath]; exists {
				log.Debug("duplicate backup path skipped", "snapshotPath", snapshotPath)
				continue
			}
			seen[snapshotPath] = struct{}{}
			files = append(files, backupFile{
				sourcePath:   cleanRoot,
				snapshotPath: snapshotPath,
				size:         info.Size(),
				modTime:      info.ModTime(),
				mode:         info.Mode(),
				modeBits:     fullModeBits(info.Mode()),
				owner:        fileOwner(info),
				winAttrs:     winFileAttrs(info),
				sd:           m.capturePermission(cleanRoot, nil, &permissionReport{}),
			})
			continue
		}

		// walkedDir/dirs/childCount defer the "does this directory need its
		// own manifest entry" decision until after the walk: emptiness is
		// only known once every child has been visited (see dirNeedsEntry).
		// childCount is keyed by the ABSOLUTE parent path and counts only
		// children that actually make it into the backup (non-excluded
		// files/symlinks/subdirs) — an excluded child, file or directory,
		// does NOT count. That matters two ways (#5493):
		//   - a directory whose children are ALL excluded (e.g. a cache dir
		//     holding only *.tmp files under a "*.tmp" exclude) still reads
		//     as empty and gets its own manifest entry, same as a directory
		//     that was always empty.
		//   - a directory that is ITSELF excluded (walkedDir.forced below)
		//     is force-recorded regardless of childCount/mode — its contents
		//     are skipped, but the directory's presence, mode, and ownership
		//     still need to survive a rebuild. This is what keeps mount
		//     points like /proc, /tmp, and /var/tmp (whole-machine preset
		//     excludes) present after a bare-metal restore: nothing else in
		//     the manifest recreates them, and systemd/update-initramfs
		//     require them to exist.
		type walkedDir struct {
			path, rel string
			// forced marks a directory that was itself pattern-excluded
			// (never the journal dir — see the walker below, which checks
			// journalDirs first and returns before this can be set for
			// it): it always gets a manifest entry — mode and ownership
			// recorded, contents skipped — bypassing dirNeedsEntry's
			// "would the default MkdirAll suffice" check, since nothing
			// else will ever recreate this directory. Carried into the
			// resulting backupFile/SnapshotFile as Placeholder, which
			// restore uses to avoid re-permissioning an already-existing
			// directory (review fix, #5493).
			forced bool
		}
		var dirs []walkedDir
		childCount := map[string]int{}

		err = filepath.WalkDir(cleanRoot, func(path string, entry fs.DirEntry, walkErr error) error {
			if err := ctx.Err(); err != nil {
				return errBackupStopped
			}
			if walkErr != nil {
				errs = append(errs, fmt.Errorf("walk error for %s: %w", path, walkErr))
				return nil
			}
			relPath, relErr := filepath.Rel(cleanRoot, path)
			if relErr != nil {
				errs = append(errs, fmt.Errorf("failed to resolve relative path for %s: %w", path, relErr))
				return nil
			}
			slashRel := filepath.ToSlash(relPath)
			if entry.IsDir() {
				if path == cleanRoot {
					return nil
				}
				// An excluded directory's CONTENTS are skipped entirely
				// (fs.SkipDir), not just its immediate files (#2418). The
				// journal-dir check rides the same fs.SkipDir path so the
				// whole checkpoint journal subtree — not just files that
				// happen to match a glob — is pruned in one step (#5581).
				//
				// The journal-dir check runs FIRST and unconditionally wins
				// (review fix): the journal directory is this run's own
				// ephemeral bookkeeping location and must NEVER appear in
				// the manifest at all — not even if it also happens to
				// match a user-configured exclude pattern (e.g. an explicit
				// "**/backup-journal/**" exclude, or simply a pattern broad
				// enough to catch it incidentally). Checking journalDirs
				// first, and returning before excludedByPattern is even
				// evaluated, means that combination can never accidentally
				// force an entry for it — see
				// TestRunBackupContext_JournalHardExclude_MatchesVSSShadowPath
				// and TestRunBackupContext_JournalHardExclude_WinsOverMatchingUserExclude.
				//
				// Only THEN does a PATTERN-excluded directory get
				// force-recorded (see walkedDir.forced above): it
				// represents a real, user-owned filesystem location (e.g.
				// /proc, /tmp under the whole-machine preset) that a
				// rebuild must still recreate.
				if isWithinAnyDir(path, journalDirs) {
					return fs.SkipDir
				}
				if excl != nil && excl.matches(slashRel) {
					dirs = append(dirs, walkedDir{path: path, rel: slashRel, forced: true})
					return fs.SkipDir
				}
				// A directory with no local representation (RECALL_ON_OPEN,
				// #7326) is not descended: enumerating it would fetch it,
				// and nothing under it is on this machine.
				if dinfo, infoErr := entry.Info(); infoErr == nil {
					if sp, skip := notStoredLocally(path, dinfo); skip {
						skips.addNotLocal(sp)
						return fs.SkipDir
					}
				}
				dirs = append(dirs, walkedDir{path: path, rel: slashRel})
				childCount[filepath.Dir(path)]++
				return nil
			}
			if excl.matches(slashRel) || isWithinAnyDir(path, journalDirs) {
				return nil
			}
			childCount[filepath.Dir(path)]++
			snapshotPath := filepath.ToSlash(filepath.Join(rootLabel, relPath))
			if _, exists := seen[snapshotPath]; exists {
				log.Debug("duplicate backup path skipped", "snapshotPath", snapshotPath)
				return nil
			}
			info, err := entry.Info() // Lstat semantics: never follows the link
			if err != nil {
				errs = append(errs, fmt.Errorf("failed to read info for %s: %w", path, err))
				return nil
			}
			if entry.Type()&os.ModeSymlink != 0 {
				target, linkErr := os.Readlink(path)
				if linkErr != nil {
					errs = append(errs, fmt.Errorf("failed to read symlink %s: %w", path, linkErr))
					return nil
				}
				seen[snapshotPath] = struct{}{}
				files = append(files, backupFile{
					sourcePath: path, snapshotPath: snapshotPath, modTime: info.ModTime(), mode: info.Mode(),
					kind: KindSymlink, linkTarget: target, owner: fileOwner(info), pathUsers: new(linkPathReader).users(path, info, target), winAttrs: winFileAttrs(info),
				})
				return nil
			}
			if sp, skip := skipBackupDataFile(path, info); skip {
				// A skipped entry cannot make its parent non-empty. Junctions
				// have their own manifest array ignored by older readers, so
				// preserve their parent directory entry as well (#7325).
				childCount[filepath.Dir(path)]--
				if sp.kind == reparseKindNotLocal {
					skips.addNotLocal(sp)
				} else if sp.kind != "" {
					if j, captured := capturedJunction(&sp, info); captured {
						skips.junctions = append(skips.junctions, j)
					} else {
						skips.add(sp)
					}
				}
				return nil
			}
			seen[snapshotPath] = struct{}{}
			files = append(files, backupFile{
				sourcePath:   path,
				snapshotPath: snapshotPath,
				size:         info.Size(),
				modTime:      info.ModTime(),
				mode:         info.Mode(),
				modeBits:     fullModeBits(info.Mode()),
				owner:        fileOwner(info),
				winAttrs:     winFileAttrs(info),
				sd:           m.capturePermission(path, nil, &permissionReport{}),
			})
			return nil
		})
		if err != nil {
			if errors.Is(err, errBackupStopped) {
				return files, skips, errBackupStopped
			}
			errs = append(errs, fmt.Errorf("backup walk failed for %s: %w", cleanRoot, err))
		}

		for _, d := range dirs {
			info, statErr := os.Lstat(d.path)
			if statErr != nil {
				continue
			}
			owner := fileOwner(info)
			// A forced (pattern-excluded — never the journal dir, see the
			// walker above) entry always gets recorded — dirNeedsEntry's
			// emptiness/mode/owner heuristics are about whether the default
			// restore behavior (MkdirAll 0755) would already recreate it
			// correctly; an excluded directory is never recreated by
			// anything else in the manifest, so it always needs its own
			// entry regardless of what dirNeedsEntry would say. It is also
			// marked Placeholder (review fix, #5493): restore must only
			// apply its mode/owner when creating it fresh, never re-apply
			// them over a directory a customer may have deliberately
			// reconfigured since the backup — see SnapshotFile.Placeholder.
			if !d.forced && !dirNeedsEntry(info, owner, childCount[d.path] == 0, m.config.CaptureSecurityDescriptors) {
				continue
			}
			snapshotPath := filepath.ToSlash(filepath.Join(rootLabel, d.rel))
			if _, exists := seen[snapshotPath]; exists {
				continue
			}
			seen[snapshotPath] = struct{}{}
			files = append(files, backupFile{
				sourcePath: d.path, snapshotPath: snapshotPath, modTime: info.ModTime(), mode: info.Mode(),
				kind: KindDir, modeBits: fullModeBits(info.Mode()), owner: owner, placeholder: d.forced,
				winAttrs: winFileAttrs(info), sd: m.capturePermission(d.path, nil, &permissionReport{}),
			})
		}
	}

	sort.Slice(files, func(i, j int) bool {
		return files[i].snapshotPath < files[j].snapshotPath
	})

	if len(files) == 0 && len(errs) > 0 {
		return nil, skips, errors.Join(errs...)
	}
	return files, skips, errors.Join(errs...)
}

func TestWalkOracle(t *testing.T) {
	for _, c := range backupCorpus(t, 42) {
		t.Run(c.name, func(t *testing.T) { checkWalkOracle(t, c) })
	}
}

func checkWalkOracle(t *testing.T, c corpusCase) {
	m := &BackupManager{config: BackupConfig{CaptureSecurityDescriptors: c.security}}
	want, ws, we := m.referenceCollect(t.Context(), c.roots, c.exclude, c.journals)
	got, gs, ge := m.collectBackupFilesWithSkips(t.Context(), c.roots, c.exclude, c.journals)
	if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(gs, ws) || fmt.Sprint(ge) != fmt.Sprint(we) {
		t.Fatalf("files %d/%d, skips %+v/%+v, errors %v/%v", len(got), len(want), gs, ws, ge, we)
	}
}
