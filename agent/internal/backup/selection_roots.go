package backup

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

// Selection-root simplification (#13803).
//
// A selection such as `C:\Users`, `c:\`, `D:\` names one tree twice: every
// file under `C:\Users` is walked, uploaded, counted and journaled once per
// root. Before the scan, a root that equals another root or lies inside one
// is dropped, so the covering root processes those files once.
//
// "Lies inside" is decided lexically by pruneCoveredRoots, but a lexical
// ancestor's walk does not always reach every file below it: it does not
// follow a symlink, junction or mount point, it skips a directory whose data
// is not stored locally, and a root-relative exclusion pattern can match a
// path under the covering root that it does not match under the nested root.
// canDropCoveredRoot rejects every such case, and the nested root is then kept
// and walked on its own exactly as before. A root is dropped only when, as of
// the check (run just before the scan, on the live paths, before any VSS
// rewrite), the covering root's walk yields every entry the nested root's
// would. The checkpoint-journal hard-exclude needs no check: both walks skip
// the journal subtree alike.

// rootCompareOptions selects how configured roots are compared.
type rootCompareOptions struct {
	// CaseInsensitive folds case when comparing (Windows file systems).
	CaseInsensitive bool
	// WindowsSyntax treats `\` as a separator and recognises drive letters
	// and UNC shares as volumes. Without it only `/` separates and only a
	// path beginning with `/` is absolute.
	WindowsSyntax bool
}

// hostRootCompareOptions are the options for this agent's own file system.
func hostRootCompareOptions() rootCompareOptions {
	win := runtime.GOOS == "windows"
	return rootCompareOptions{CaseInsensitive: win, WindowsSyntax: win}
}

// coveredRoot is a configured root that was dropped because another
// configured root already covers it. Both keep their configured spelling.
type coveredRoot struct {
	Root      string
	CoveredBy string
}

// rootKey is a configured root parsed for comparison: its volume and its
// path segments, case-folded when the options say so, plus the segments in
// their configured spelling.
type rootKey struct {
	volume string
	segs   []string
	raw    []string
}

// parseRoot parses an absolute root. ok is false for anything that is not
// plainly absolute — empty, relative, drive-relative (`C:` or `C:foo`),
// root-relative on Windows (`\foo`), a `\\?\` or `\\.\` device path, or any
// path with a `..` segment. Such roots are never dropped and never cover
// another root; the walk handles them exactly as before.
func parseRoot(root string, opts rootCompareOptions) (rootKey, bool) {
	if root == "" {
		return rootKey{}, false
	}
	s := root
	var volume string
	if opts.WindowsSyntax {
		s = strings.ReplaceAll(s, `\`, "/")
		switch {
		case len(s) >= 3 && isDriveLetter(s[0]) && s[1] == ':' && s[2] == '/':
			volume = s[:2]
			s = s[2:]
		case strings.HasPrefix(s, "//"):
			parts := strings.SplitN(strings.TrimLeft(s, "/"), "/", 3)
			if len(parts) < 2 || parts[0] == "" || parts[1] == "" || parts[0] == "?" || parts[0] == "." {
				return rootKey{}, false
			}
			volume = "//" + parts[0] + "/" + parts[1]
			s = "/"
			if len(parts) == 3 {
				s += parts[2]
			}
		default:
			return rootKey{}, false
		}
	} else if !strings.HasPrefix(s, "/") {
		return rootKey{}, false
	}
	var raw []string
	for seg := range strings.SplitSeq(s, "/") {
		switch seg {
		case "", ".":
			continue
		case "..":
			return rootKey{}, false
		}
		raw = append(raw, seg)
	}
	k := rootKey{volume: volume, raw: raw, segs: raw}
	if opts.CaseInsensitive {
		k.volume = strings.ToLower(volume)
		k.segs = make([]string, len(raw))
		for i, seg := range raw {
			k.segs[i] = strings.ToLower(seg)
		}
	}
	return k, true
}

func isDriveLetter(c byte) bool {
	return ('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z')
}

// covers reports whether outer equals inner or is one of its ancestors,
// compared on whole path segments (so `C:\Users` never covers `C:\UsersOld`).
func (outer rootKey) covers(inner rootKey) bool {
	if outer.volume != inner.volume || len(outer.segs) > len(inner.segs) {
		return false
	}
	for i, seg := range outer.segs {
		if inner.segs[i] != seg {
			return false
		}
	}
	return true
}

// pruneCoveredRoots drops every root that equals an earlier root or lies
// inside another root, and returns the surviving roots in their configured
// order together with one coveredRoot per dropped root. Of equal roots the
// first spelling survives; a dropped root is reported against the outermost
// surviving root that covers it and that canDrop accepted.
//
// canDrop is asked before each drop with the covering root, the nested root
// and the nested root's segments below the covering root (in the nested
// root's own spelling). When it says no the nested root is kept, and a root
// deeper still may then be dropped under it. Pure: canDrop is the only call
// out, so callers on every platform can test the rule.
func pruneCoveredRoots(roots []string, opts rootCompareOptions, canDrop func(outer, inner string, rel []string) bool) ([]string, []coveredRoot) {
	keys := make([]rootKey, len(roots))
	parsed := make([]bool, len(roots))
	for i, r := range roots {
		keys[i], parsed[i] = parseRoot(r, opts)
	}

	// Outer roots first (fewer segments), configured order among equals, so
	// a root's possible covering roots are all decided before it is.
	order := make([]int, len(roots))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool {
		return len(keys[order[a]].segs) < len(keys[order[b]].segs)
	})

	dropped := make([]bool, len(roots))
	coveredBy := make([]int, len(roots))
	var survivors []int // in processing order: outermost first
	for _, i := range order {
		if !parsed[i] {
			continue
		}
		for _, j := range survivors {
			if !keys[j].covers(keys[i]) {
				continue
			}
			rel := keys[i].raw[len(keys[j].raw):]
			if canDrop == nil || canDrop(roots[j], roots[i], rel) {
				dropped[i] = true
				coveredBy[i] = j
				break
			}
		}
		if !dropped[i] {
			survivors = append(survivors, i)
		}
	}

	kept := make([]string, 0, len(roots))
	var covered []coveredRoot
	for i, r := range roots {
		if dropped[i] {
			covered = append(covered, coveredRoot{Root: r, CoveredBy: roots[coveredBy[i]]})
			continue
		}
		kept = append(kept, r)
	}
	return kept, covered
}

// effectiveBackupRoots is the run's selection after pruneCoveredRoots, with
// this host's comparison rules and the walk-equivalence check below.
func effectiveBackupRoots(roots []string, excludes []string) ([]string, []coveredRoot) {
	excl := newExcludeMatcher(excludes)
	// Stat the way the walk stats: with cloud placeholders exposed, so a
	// directory the walk will not descend into (#7326) does not look like a
	// plain directory here. Synchronous on this goroutine, like the walk.
	releasePlaceholders := exposePlaceholdersForWalk()
	defer releasePlaceholders()
	return pruneCoveredRoots(roots, hostRootCompareOptions(), func(outer, _ string, rel []string) bool {
		return canDropCoveredRoot(outer, rel, excl)
	})
}

// canDropCoveredRoot reports whether walking outer yields every entry that
// walking outer/rel... on its own would: no exclusion pattern treats the two
// walks differently, and every path component from outer down to the nested
// root is a plain directory the walk descends into.
func canDropCoveredRoot(outer string, rel []string, excl *excludeMatcher) bool {
	if len(rel) == 0 {
		return true // the same root twice: the two walks are identical
	}
	if excl.excludesDifferentlyBelow(rel) {
		return false
	}
	return outerWalkReaches(outer, rel)
}

// outerWalkReaches reports whether the backup walk from outer descends to
// outer/rel...: outer and every component of rel are real directories (not
// symlinks, junctions, mount points or other reparse points, and stored
// locally), except that the last component may be a regular file. Any
// error, including a missing path, answers no: the nested root is then kept
// and the walk reports the problem as it always has.
func outerWalkReaches(outer string, rel []string) bool {
	p := cleanBackupRoot(outer)
	info, err := os.Lstat(p)
	if err != nil || !info.IsDir() {
		return false
	}
	for i, seg := range rel {
		p = filepath.Join(p, seg)
		info, err := os.Lstat(p)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return false
		}
		if _, notLocal := notStoredLocally(p, info); notLocal {
			return false
		}
		if info.IsDir() {
			continue
		}
		if i == len(rel)-1 && info.Mode().IsRegular() {
			continue
		}
		return false
	}
	return true
}

// excludesDifferentlyBelow reports whether a walk started at a covering root
// could exclude something at or below a nested root (whose path below the
// covering root is rel) that a walk started at the nested root would not.
// Exclusion patterns are matched against root-relative paths, so `/Users/**`
// or `Users/*/AppData/**` from `C:\` excludes files that a walk from
// `C:\Users` keeps.
//
// The check never under-reports (it may over-report, which only keeps a root
// that could have been dropped): base-name patterns are
// tested against each component of rel (the walk tests every directory it
// passes), and each path pattern is run over rel as a small automaton. The
// walks differ if a pattern fully matches a component of rel (that directory,
// and everything below it, is skipped) or if, after rel, the pattern can be in
// a state the nested walk's start cannot be in (a match begun above the nested
// root, which may complete below it). It also tests the nested root's own
// name, which the nested walk never tests; that is the over-report. When it
// answers no, a walk from the covering root never excludes more than the
// nested walk, so dropping the nested root loses nothing.
func (m *excludeMatcher) excludesDifferentlyBelow(rel []string) bool {
	if m == nil || len(rel) == 0 {
		return false
	}
	segs := rel
	if m.caseInsensitive {
		segs = make([]string, len(rel))
		for i, s := range rel {
			segs[i] = strings.ToLower(s)
		}
	}
	for _, seg := range segs {
		for _, p := range m.baseName {
			if ok, _ := path.Match(p, seg); ok {
				return true
			}
		}
	}
	for _, pat := range m.relPath {
		start := patternClosure(pat, map[int]bool{0: true})
		states := start
		for _, seg := range segs {
			next := map[int]bool{}
			for k := range states {
				if k >= len(pat) {
					continue
				}
				if pat[k] == "**" {
					next[k] = true
				} else if ok, err := path.Match(pat[k], seg); err == nil && ok {
					next[k+1] = true
				}
			}
			states = patternClosure(pat, next)
			if states[len(pat)] {
				return true
			}
			if len(states) == 0 {
				break
			}
		}
		for k := range states {
			if !start[k] {
				return true
			}
		}
	}
	return false
}

// patternClosure adds, for every state sitting on a "**" segment, the state
// after it ("**" may span zero segments).
func patternClosure(pat []string, states map[int]bool) map[int]bool {
	for changed := true; changed; {
		changed = false
		for k := range states {
			if k < len(pat) && pat[k] == "**" && !states[k+1] {
				states[k+1] = true
				changed = true
			}
		}
	}
	return states
}

// coveredRootsSummary renders the dropped roots for the job warning, capped
// like the other per-item summaries in this package.
func coveredRootsSummary(covered []coveredRoot) string {
	parts := make([]string, 0, len(covered))
	for i, c := range covered {
		if i == maxUploadFailureDetails {
			parts = append(parts, fmt.Sprintf("(+%d more)", len(covered)-maxUploadFailureDetails))
			break
		}
		parts = append(parts, c.Root+" is inside "+c.CoveredBy)
	}
	return "backup selection simplified, each file is backed up once under the outer folder: " + strings.Join(parts, "; ")
}
