package backup

import (
	"context"
	"os"
	pathpkg "path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

var (
	unixRoots        = rootCompareOptions{}
	windowsRoots     = rootCompareOptions{CaseInsensitive: true, WindowsSyntax: true}
	windowsRootsCase = rootCompareOptions{WindowsSyntax: true}
)

func allowDrop(outer, inner string, rel []string) bool { return true }

func TestPruneCoveredRoots(t *testing.T) {
	tests := []struct {
		name    string
		roots   []string
		opts    rootCompareOptions
		kept    []string
		dropped []coveredRoot
	}{
		{
			name:    "equal roots keep the first spelling",
			roots:   []string{"/data", "/data/"},
			opts:    unixRoots,
			kept:    []string{"/data"},
			dropped: []coveredRoot{{Root: "/data/", CoveredBy: "/data"}},
		},
		{
			name:    "nested root is dropped wherever it appears",
			roots:   []string{"/data/a", "/data"},
			opts:    unixRoots,
			kept:    []string{"/data"},
			dropped: []coveredRoot{{Root: "/data/a", CoveredBy: "/data"}},
		},
		{
			name:    "filesystem root covers everything",
			roots:   []string{"/home", "/"},
			opts:    unixRoots,
			kept:    []string{"/"},
			dropped: []coveredRoot{{Root: "/home", CoveredBy: "/"}},
		},
		{
			name:  "unix comparison is case-sensitive",
			roots: []string{"/Data", "/data/a"},
			opts:  unixRoots,
			kept:  []string{"/Data", "/data/a"},
		},
		{
			name:    "mixed case with the flag on: the issue's selection",
			roots:   []string{`C:\Users`, `c:\`, `D:\`},
			opts:    windowsRoots,
			kept:    []string{`c:\`, `D:\`},
			dropped: []coveredRoot{{Root: `C:\Users`, CoveredBy: `c:\`}},
		},
		{
			name:  "mixed case with the flag off",
			roots: []string{`C:\Users`, `c:\`, `D:\`},
			opts:  windowsRootsCase,
			kept:  []string{`C:\Users`, `c:\`, `D:\`},
		},
		{
			name:    "equal roots differing only in case, flag on",
			roots:   []string{`C:\Data`, `c:\DATA\`},
			opts:    windowsRoots,
			kept:    []string{`C:\Data`},
			dropped: []coveredRoot{{Root: `c:\DATA\`, CoveredBy: `C:\Data`}},
		},
		{
			name:  "sibling with a shared prefix is not inside",
			roots: []string{`C:\Users`, `C:\UsersOld`},
			opts:  windowsRoots,
			kept:  []string{`C:\Users`, `C:\UsersOld`},
		},
		{
			name:  "unix sibling with a shared prefix is not inside",
			roots: []string{"/data", "/data2"},
			opts:  unixRoots,
			kept:  []string{"/data", "/data2"},
		},
		{
			name:    "volume root with a trailing separator covers its volume",
			roots:   []string{`C:\`, `C:\Users`},
			opts:    windowsRoots,
			kept:    []string{`C:\`},
			dropped: []coveredRoot{{Root: `C:\Users`, CoveredBy: `C:\`}},
		},
		{
			name:    "forward slashes and doubled separators on Windows",
			roots:   []string{`C:/`, `C:\\Users\\bob`},
			opts:    windowsRoots,
			kept:    []string{`C:/`},
			dropped: []coveredRoot{{Root: `C:\\Users\\bob`, CoveredBy: `C:/`}},
		},
		{
			// `C:` with no separator is drive-relative (that drive's current
			// directory), not the volume root, so it neither covers nor is
			// covered by anything.
			name:  "volume root without a trailing separator is drive-relative",
			roots: []string{`C:`, `C:\Users`, `C:\`},
			opts:  windowsRoots,
			kept:  []string{`C:`, `C:\`},
			dropped: []coveredRoot{
				{Root: `C:\Users`, CoveredBy: `C:\`},
			},
		},
		{
			name:  "three roots where two are covered, order preserved",
			roots: []string{"/x", "/a/b", "/a", "/a/c/d"},
			opts:  unixRoots,
			kept:  []string{"/x", "/a"},
			dropped: []coveredRoot{
				{Root: "/a/b", CoveredBy: "/a"},
				{Root: "/a/c/d", CoveredBy: "/a"},
			},
		},
		{
			name:  "a chain reports the surviving outermost root",
			roots: []string{"/a/b/c", "/a/b", "/a"},
			opts:  unixRoots,
			kept:  []string{"/a"},
			dropped: []coveredRoot{
				{Root: "/a/b/c", CoveredBy: "/a"},
				{Root: "/a/b", CoveredBy: "/a"},
			},
		},
		{
			name:  "UNC share covers its subfolders only",
			roots: []string{`\\srv\share`, `\\srv\share\x`, `\\srv\share2\x`},
			opts:  windowsRoots,
			kept:  []string{`\\srv\share`, `\\srv\share2\x`},
			dropped: []coveredRoot{
				{Root: `\\srv\share\x`, CoveredBy: `\\srv\share`},
			},
		},
		{
			name:  "relative and dot-dot roots are never compared",
			roots: []string{"data", "data/x", "/a", "/a/../a/b"},
			opts:  unixRoots,
			kept:  []string{"data", "data/x", "/a", "/a/../a/b"},
		},
		{
			name:  "device paths are never compared",
			roots: []string{`\\?\C:\`, `\\?\C:\Users`},
			opts:  windowsRoots,
			kept:  []string{`\\?\C:\`, `\\?\C:\Users`},
		},
		{
			name:  "empty roots are left for the walk to report",
			roots: []string{"", "/a", ""},
			opts:  unixRoots,
			kept:  []string{"", "/a", ""},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			kept, dropped := pruneCoveredRoots(tt.roots, tt.opts, allowDrop)
			if !reflect.DeepEqual(kept, tt.kept) {
				t.Errorf("kept = %q, want %q", kept, tt.kept)
			}
			if !reflect.DeepEqual(dropped, tt.dropped) {
				t.Errorf("dropped = %+v, want %+v", dropped, tt.dropped)
			}
		})
	}
}

// A root the covering walk would not reach (canDrop says no) is kept, and a
// deeper root may still be dropped under it.
func TestPruneCoveredRoots_VetoKeepsTheRoot(t *testing.T) {
	var asked [][2]string
	canDrop := func(outer, inner string, rel []string) bool {
		asked = append(asked, [2]string{outer, inner})
		return outer != "/a" || (inner != "/a/b" && inner != "/a/b/c")
	}
	kept, dropped := pruneCoveredRoots([]string{"/a", "/a/b", "/a/b/c"}, unixRoots, canDrop)
	if want := []string{"/a", "/a/b"}; !reflect.DeepEqual(kept, want) {
		t.Fatalf("kept = %q, want %q", kept, want)
	}
	if want := []coveredRoot{{Root: "/a/b/c", CoveredBy: "/a/b"}}; !reflect.DeepEqual(dropped, want) {
		t.Fatalf("dropped = %+v, want %+v", dropped, want)
	}
}

func TestPruneCoveredRoots_PassesRelativeSegmentsInInnerSpelling(t *testing.T) {
	var gotRel []string
	canDrop := func(outer, inner string, rel []string) bool {
		gotRel = rel
		return true
	}
	pruneCoveredRoots([]string{`c:\`, `C:\Users\Bob\`}, windowsRoots, canDrop)
	if want := []string{"Users", "Bob"}; !reflect.DeepEqual(gotRel, want) {
		t.Fatalf("rel = %q, want %q", gotRel, want)
	}
}

func TestExcludeMatcher_ExcludesDifferentlyBelow(t *testing.T) {
	presetWindows := []string{
		"**/AppData/Local/Temp/**",
		"**/AppData/Local/Microsoft/Windows/INetCache/**",
		"$RECYCLE.BIN/**",
		"Thumbs.db",
		"*.tmp",
		"node_modules/**",
		"/pagefile.sys",
	}
	tests := []struct {
		name     string
		patterns []string
		ci       bool
		rel      []string
		want     bool
	}{
		{name: "no excludes", patterns: nil, rel: []string{"Users"}, want: false},
		{name: "preset patterns apply the same in both walks", patterns: presetWindows, ci: true, rel: []string{"Users"}, want: false},
		{name: "preset patterns, deeper nested root", patterns: presetWindows, ci: true, rel: []string{"Users", "bob", "Documents"}, want: false},
		{name: "a multi-segment pattern that starts above the nested root", patterns: []string{"Users/*/AppData/**"}, ci: true, rel: []string{"users"}, want: true},
		{name: "an anchored pattern that names the nested root", patterns: []string{"/Users/**"}, ci: true, rel: []string{"Users"}, want: true},
		{name: "an anchored pattern elsewhere", patterns: []string{"/proc/**"}, rel: []string{"home"}, want: false},
		{name: "an anchored pattern that would reach into the nested root", patterns: []string{"/home/*/cache/**"}, rel: []string{"home"}, want: true},
		{name: "a base-name pattern matching the nested root", patterns: []string{"Temp"}, ci: true, rel: []string{"Users", "temp"}, want: true},
		{name: "a base-name pattern matching an ancestor", patterns: []string{"*.old"}, rel: []string{"data.old", "x"}, want: true},
		{name: "a multi-segment pattern matching an ancestor exactly", patterns: []string{"a/b"}, rel: []string{"a", "b", "c"}, want: true},
		{name: "case-sensitive matcher does not fold", patterns: []string{"Temp"}, rel: []string{"temp"}, want: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m := newExcludeMatcherForOS(tt.patterns, tt.ci)
			if got := m.excludesDifferentlyBelow(tt.rel); got != tt.want {
				t.Fatalf("excludesDifferentlyBelow(%q) = %v, want %v", tt.rel, got, tt.want)
			}
		})
	}
}

// The wiring: a nested root is walked once, and the job says so.
func TestRunBackupContext_CoveredRootIsProcessedOnce(t *testing.T) {
	provider := newMockProvider()
	root := t.TempDir()
	sub := pathpkg.Join(root, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, root, "top.txt", "top")
	createTempFile(t, sub, "inner.txt", "inner")

	mgr := NewBackupManager(BackupConfig{
		Provider:   provider,
		Paths:      []string{sub, root},
		StagingDir: t.TempDir(),
	})
	job, err := mgr.RunBackupContext(context.Background(), nil)
	if err != nil {
		t.Fatalf("RunBackupContext: %v", err)
	}
	if job.Snapshot == nil {
		t.Fatal("expected a snapshot")
	}
	counts := map[string]int{}
	for _, f := range job.Snapshot.Files {
		if f.HasContent() {
			counts[pathpkg.Base(f.SourcePath)]++
		}
	}
	if counts["inner.txt"] != 1 || counts["top.txt"] != 1 {
		t.Fatalf("each file must be in the snapshot once, got %v", counts)
	}
	if !strings.Contains(job.Warning, sub) || !strings.Contains(job.Warning, root) {
		t.Fatalf("the job warning must name the dropped root and the root covering it, got %q", job.Warning)
	}
}

// An exclusion that applies only from the outer root keeps the nested root,
// so nothing the user selected is lost.
func TestRunBackupContext_CoveredRootKeptWhenAnExcludeDiffers(t *testing.T) {
	provider := newMockProvider()
	root := t.TempDir()
	sub := pathpkg.Join(root, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, sub, "inner.txt", "inner")

	mgr := NewBackupManager(BackupConfig{
		Provider:   provider,
		Paths:      []string{root, sub},
		Excludes:   []string{"/sub/**"},
		StagingDir: t.TempDir(),
	})
	job, err := mgr.RunBackupContext(context.Background(), nil)
	if err != nil {
		t.Fatalf("RunBackupContext: %v", err)
	}
	found := false
	for _, f := range job.Snapshot.Files {
		if pathpkg.Base(f.SourcePath) == "inner.txt" {
			found = true
		}
	}
	if !found {
		t.Fatalf("the nested root's file was lost: %+v", job.Snapshot.Files)
	}
}

// Decision 5: a checkpoint journal written for the configured (overlapping)
// roots must not be resumed by a run whose roots were simplified — that run
// would mix two walks' object layouts into one snapshot.
func TestRunBackupContext_JournalOfUnprunedRootsIsNotResumed(t *testing.T) {
	for _, tc := range []struct {
		name       string
		paths      func(root, sub string) []string
		wantResume bool
	}{
		// Control: proves the seeded journal is resumable at all, so the
		// pruned case's fresh snapshot is caused by the pruning.
		{name: "no overlap resumes", paths: func(root, _ string) []string { return []string{root} }, wantResume: true},
		{name: "overlap does not resume", paths: func(root, sub string) []string { return []string{sub, root} }, wantResume: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			provider := newMockProvider()
			stagingDir := t.TempDir()
			root := t.TempDir()
			sub := pathpkg.Join(root, "sub")
			if err := os.MkdirAll(sub, 0o755); err != nil {
				t.Fatal(err)
			}
			createTempFile(t, sub, "inner.txt", "inner")
			paths := tc.paths(root, sub)

			journalDir, ok := resolveJournalDir(stagingDir)
			if !ok {
				t.Fatal("no journal dir")
			}
			seeded, _, err := openSnapshotJournal(journalDir, journalIdentity(provider, paths), journalMaxAge)
			if err != nil {
				t.Fatalf("openSnapshotJournal: %v", err)
			}
			if err := seeded.Record(SnapshotFile{SourcePath: "/gone.txt", Size: 1, ModTime: time.Now()}); err != nil {
				t.Fatalf("Record: %v", err)
			}
			seededID := seeded.snapshotID
			seeded.Abandon()

			mgr := NewBackupManager(BackupConfig{Provider: provider, Paths: paths, StagingDir: stagingDir})
			job, err := mgr.RunBackupContext(context.Background(), nil)
			if err != nil {
				t.Fatalf("RunBackupContext: %v", err)
			}
			if job.Snapshot == nil {
				t.Fatal("expected a snapshot")
			}
			if resumed := job.Snapshot.ID == seededID; resumed != tc.wantResume {
				t.Fatalf("resumed the seeded snapshot = %v, want %v", resumed, tc.wantResume)
			}
		})
	}
}

// A directory whose data is not stored locally is not descended by the walk
// (#7326), so a nested root below it is not covered and must be kept.
func TestOuterWalkReaches_OfflineDirectoryIsNotReached(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(pathpkg.Join(root, "cloud", "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !outerWalkReaches(root, []string{"cloud", "docs"}) {
		t.Fatal("control: plain directories must be reached")
	}
	orig := rawWinAttrsFor
	rawWinAttrsFor = func(info os.FileInfo) uint32 {
		if info.Name() == "cloud" {
			return winAttrOffline
		}
		return 0
	}
	t.Cleanup(func() { rawWinAttrsFor = orig })
	if outerWalkReaches(root, []string{"cloud", "docs"}) {
		t.Fatal("a nested root below an offline directory was treated as reached")
	}
}
