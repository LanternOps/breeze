//go:build !windows

package bmr

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// emulateWindowsLinks gives symlinks the two kinds they have on Windows. A
// link leads either to a file or to a folder, for good. os.Symlink takes the
// kind from what the target is at that moment, a file if it is missing. A
// link of the wrong kind cannot be opened, although names below it can.
func emulateWindowsLinks(t *testing.T) {
	t.Helper()
	toFolder := map[uint64]bool{} // by inode, so a rename keeps the kind
	inode := func(info os.FileInfo) uint64 { return uint64(info.Sys().(*syscall.Stat_t).Ino) }
	var stat func(path string) (os.FileInfo, error)
	nested := 0
	stat = func(path string) (os.FileInfo, error) {
		// linkDestination drops `..` without a look at the link before it, so it
		// can find a circle where os.Stat finds none.
		if nested++; nested > maxLinkHops {
			nested--
			return nil, &os.PathError{Op: "CreateFile", Path: path, Err: syscall.ELOOP}
		}
		defer func() { nested-- }()
		info, err := os.Stat(path)
		if err != nil {
			return nil, err
		}
		link, err := os.Lstat(path)
		if err != nil || link.Mode()&os.ModeSymlink == 0 {
			return info, err
		}
		target, err := os.Readlink(path)
		if err != nil {
			return nil, err
		}
		if _, err := stat(linkDestination(path, target)); err != nil {
			return nil, err
		}
		if info.IsDir() != toFolder[inode(link)] {
			return nil, &os.PathError{Op: "CreateFile", Path: path, Err: errors.New("the link has the wrong kind")}
		}
		return info, nil
	}
	symlink := func(folder func(target, path string) bool) func(target, path string) error {
		return func(target, path string) error {
			kind := folder(target, path)
			if err := os.Symlink(target, path); err != nil {
				return err
			}
			info, err := os.Lstat(path)
			if err == nil {
				toFolder[inode(info)] = kind
			}
			return err
		}
	}
	var mkdirAll func(path string, mode os.FileMode) error
	mkdirAll = func(path string, mode os.FileMode) error { // as os.MkdirAll
		if info, err := stat(path); err == nil {
			if info.IsDir() {
				return nil
			}
			return &os.PathError{Op: "mkdir", Path: path, Err: syscall.ENOTDIR}
		}
		if parent := filepath.Dir(path); parent != path {
			if err := mkdirAll(parent, mode); err != nil {
				return err
			}
		}
		err := os.Mkdir(path, mode)
		if info, statErr := os.Lstat(path); err != nil && statErr == nil && info.IsDir() {
			return nil
		}
		return err
	}
	origStat, origMkdirAll, origSymlink, origFolder, origOpens := statFn, mkdirAllFn, symlinkFile, symlinkFolderFn, linkOpensFolder
	t.Cleanup(func() {
		statFn, mkdirAllFn, symlinkFile, symlinkFolderFn, linkOpensFolder = origStat, origMkdirAll, origSymlink, origFolder, origOpens
	})
	statFn, mkdirAllFn = stat, mkdirAll
	symlinkFile = symlink(func(target, path string) bool {
		info, err := stat(linkDestination(path, target))
		return err == nil && info.IsDir()
	})
	symlinkFolderFn = symlink(func(string, string) bool { return true })
	linkOpensFolder = func(path string) bool {
		info, err := os.Lstat(path)
		return err == nil && toFolder[inode(info)]
	}
}

// The recoveries in place again, with links as Windows has them. No link
// comes back there while its volume is away: only one that stands can carry.
func TestRecoveryLinks_WithWindowsLinks(t *testing.T) {
	for name, test := range map[string]func(*testing.T){
		"the link comes back":         TestRecoveryLinks_InPlaceTheLinkComesBackAndCarriesItsContent,
		"chains and missing targets":  TestRecoveryLinks_InPlaceChainsAndMissingTargets,
		"a link that leads nowhere":   TestRecoveryLinks_InPlaceALinkThatLeadsNowhereGivesWay,
		"a real folder":               TestRecoveryLinks_InPlaceARealFolderStays,
		"a target below a later link": TestRecoveryLinks_InPlaceTheTargetLiesBelowALaterLink,
		"an existing link":            TestRecoveryLinks_NeverWritesThroughAnExistingLink,
		"case":                        TestRecoveryLinks_CaseFollowsTheVolume,
		"content at and below":        TestRecoveryLinks_ContentStaysAndLinkIsLeftOut,
		"the recorded link":           TestRecoveryLinks_InPlaceTheRecordedLinkIsFollowed,
		"a folder link to a file":     TestRecoveryLinks_InPlaceAFolderLinkToAFileGivesWay,
		"links without content":       TestRecoveryLinks_LinksWithoutContentOpenTheirFolder,
		"a right link, no content":    TestRecoveryLinks_ARightLinkWithoutContentIsNotTouched,
		"one place under two names":   TestRecoveryLinks_ARestoredFileIsNotReplacedByALink,
		"a right link":                TestRecoveryLinks_ARightLinkIsNotTouched,
		"another link":                TestRecoveryLinks_AnotherLinkAtARecordedPlace,
		"a place that moves":          TestRecoveryLinks_ARestoredLinkMovesThePlaceOfAnother,
		"behind a late link":          TestRecoveryLinks_ALinkBehindALateLink,
		"where a late link leads":     TestRecoveryLinks_AStandingLinkWhereALateLinkLeads,
		"a late link behind another":  TestRecoveryLinks_ALateLinkBehindALateLinkComesBack,
		"behind a link to come":       TestRecoveryLinks_AStandingLinkBehindALinkToCome,
		"where a link was":            TestRecoveryLinks_AStandingLinkWhereARecordedOneWas,
		"every spelling":              TestRecoveryLinks_ARestoredFileStaysInEverySpelling,
	} {
		t.Run(name, func(t *testing.T) {
			emulateWindowsLinks(t)
			test(t)
		})
	}
}
