package backup

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
	"github.com/breeze-rmm/agent/internal/backup/vss"
)

const (
	diffArea     = `{3808876b-c176-4e48-b7ae-04046e6cc752}`
	diffAreaCopy = `{0b7f3c2e-5a1d-4c8e-9f60-000000000001}` + diffArea
	shadowSeven  = `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7`
)

func TestNeverBackedUp(t *testing.T) {
	defer SetVolumeNameForTest(windowsVolumeName2)()
	for name, want := range map[string]bool{
		`C:\pagefile.sys`: true, `C:\hiberfil.sys`: true, `C:\swapfile.sys`: true,
		`D:\pagefile.sys`: true, `d:\PageFile.SYS`: true, `C:/pagefile.sys`: true,
		`\\?\C:\pagefile.sys`: true, `//?/C:/hiberfil.sys`: true, `\\.\D:\swapfile.sys`: true,
		shadowSeven + `\pagefile.sys`: true, strings.ToLower(shadowSeven) + `\HIBERFIL.SYS`: true,

		`C:\System Volume Information\` + diffArea:                            true,
		`D:\System Volume Information\` + diffAreaCopy:                        true,
		`c:/system volume information/` + strings.ToUpper(diffAreaCopy):       true,
		shadowSeven + `\System Volume Information\` + diffAreaCopy:            true,
		`\\?\C:\SYSTEM VOLUME INFORMATION\` + diffArea:                        true,
		`C:\System Volume Information\tracking.log`:                           false,
		`C:\System Volume Information`:                                        false,
		`C:\System Volume Information\{0b7f3c2e-5a1d-4c8e-9f60-000000000001}`: false,
		`C:\System Volume Information\pagefile.sys`:                           false,
		`C:\System Volume Information\old\` + diffArea:                        false,
		`C:\data\System Volume Information\` + diffArea:                       false,
		shadowSeven + `\data\System Volume Information\` + diffArea:           false,
		`C:\` + diffArea:       false,
		`C:\Other\` + diffArea: false,
		`C:\data\pagefile.sys`: false, `C:\data\hiberfil.sys`: false, `D:\x\swapfile.sys`: false,
		shadowSeven + `\data\pagefile.sys`: false, `\\?\C:\data\pagefile.sys`: false,
		`C:\pagefile.sys\notes.txt`: false, `C:\pagefile.sys.bak`: false, `C:\my pagefile.sys`: false,
		`C:pagefile.sys`: false, `\\server\share\pagefile.sys`: false, `\\?\UNC\server\share\pagefile.sys`: false,
		`C:\`: false, `C:`: false, shadowSeven: false, shadowSeven + `\`: false, ``: false,
		`pagefile.sys`: false, `/pagefile.sys`: false, `/srv/C:/pagefile.sys`: false,
	} {
		if got := neverBackedUp(name); got != want {
			t.Errorf("neverBackedUp(%q) = %t, want %t", name, got, want)
		}
	}
}

// Off Windows these are ordinary names.
func TestNeverBackedUpIsWindowsOnly(t *testing.T) {
	skipOnWindows(t)
	for _, name := range []string{`C:\pagefile.sys`, "C:/pagefile.sys", "/pagefile.sys", "/C:/pagefile.sys"} {
		if neverBackedUp(name) {
			t.Errorf("%q left out", name)
		}
	}
}

// systemFileTree fills the root of a drive with Windows' own files, and with
// files that only share a name with them.
func systemFileTree(t *testing.T, root string) {
	t.Helper()
	svi := mkdirs(t, filepath.Join(root, "System Volume Information"))
	for _, name := range []string{"pagefile.sys", "Hiberfil.sys"} {
		settledFile(t, root, name, "system")
	}
	settledFile(t, svi, diffArea, "system")
	settledFile(t, svi, diffAreaCopy, "system")
	settledFile(t, svi, "tracking.log", "ordinary")
	settledFile(t, mkdirs(t, filepath.Join(root, "Data")), "pagefile.sys", "ordinary")
	settledFile(t, mkdirs(t, filepath.Join(root, "swapfile.sys")), "in a folder", "ordinary")
	settledFile(t, mkdirs(t, filepath.Join(root, "Data", "System Volume Information")), diffArea, "ordinary")
}

// What stays of systemFileTree and bareDriveTree, relative to the drive.
var ordinaryFiles = []string{
	"Data/System Volume Information/" + diffArea, "Data/f", "Data/pagefile.sys",
	"System Volume Information/tracking.log", "Users/a/g", "swapfile.sys/in a folder",
}

func systemFileMachine(t *testing.T) {
	t.Helper()
	bareDriveMachine(t)
	systemFileTree(t, `C:\`)
}

func below(prefix string, names []string) []string {
	var out []string
	for _, name := range names {
		out = append(out, prefix+name)
	}
	return out
}

func TestRunsLeaveOutWindowsSystemFiles(t *testing.T) {
	skipOnWindows(t)
	for _, pass := range eachFilePass {
		for name, shadow := range map[string]string{"live": "", "shadow device": shadowSeven, "shadow elsewhere": "mapped"} {
			if pass == "inmemory" && shadow == "mapped" {
				continue // this pass knows a shadow copy only by its device name
			}
			t.Run(pass+"/"+name, func(t *testing.T) {
				bareDriveMachine(t)
				t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
				cfg := BackupConfig{Provider: newMockProvider(), StagingDir: t.TempDir(), AgentID: "agent",
					// The last two select a folder below the root and such files themselves.
					Paths: []string{`C:\`, `C:\/System Volume Information`, `C:\/pagefile.sys`}}
				prefix, root := `C:\/`, `C:\`
				switch shadow {
				case shadowSeven:
					root = shadow + `\`
					prefix = root + "/"
				case "mapped":
					root, prefix = t.TempDir(), "C:/"
				}
				if shadow != "" {
					cfg.VSSEnabled = true
					cfg.VSSProvider = &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{"C:": strings.TrimSuffix(root, `\`)}}}
					cfg.Paths = []string{"C:"}
					bareDriveTree(t, root)
				}
				systemFileTree(t, root)
				store := cfg.Provider.(*mockProvider)
				job, err := NewBackupManager(cfg).RunBackupContext(t.Context(), nil)
				if err != nil {
					t.Fatal(err)
				}
				s := storedManifest(t, store, job)
				got := slices.Compact(fileNames(s.Files))
				if want := below(prefix, ordinaryFiles); !slices.Equal(got, want) {
					t.Errorf("backed up %q, want %q", got, want)
				}
				if job.Warning != "" || job.Status != jobStatusCompleted || s.IncompleteFiles != 0 || job.ErrorCount != 0 {
					t.Errorf("left out with a message: status %s, warning %q, incomplete %d", job.Status, job.Warning, s.IncompleteFiles)
				}
			})
		}
	}
}

// With nothing else in it the folder is an empty one, and keeps its entry.
func TestFolderWithOnlyShadowStorageStays(t *testing.T) {
	skipOnWindows(t)
	for _, pass := range eachFilePass {
		t.Run(pass, func(t *testing.T) {
			bareDriveMachine(t)
			t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
			settledFile(t, mkdirs(t, `C:\/System Volume Information`), diffArea, "system")
			store := newMockProvider()
			job, err := NewBackupManager(BackupConfig{Provider: store, Paths: []string{`C:\`}, StagingDir: t.TempDir(), AgentID: "agent"}).RunBackupContext(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			if files := storedManifest(t, store, job).Files; !slices.ContainsFunc(files, func(f SnapshotFile) bool {
				return f.Kind == KindDir && journalEntryKey(f) == `C:\/System Volume Information`
			}) {
				t.Errorf("the folder is missing from %+v", files)
			}
		})
	}
}

// The last backup of an earlier agent holds a page file that could be read.
func TestIncrementalDropsSystemFilesOfTheBase(t *testing.T) {
	skipOnWindows(t)
	for _, pass := range eachFilePass {
		t.Run(pass, func(t *testing.T) {
			systemFileMachine(t)
			t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
			store := newMockProvider()
			m := NewBackupManager(BackupConfig{Provider: store, Paths: []string{`C:\`}, StagingDir: t.TempDir(), AgentID: "agent"})
			restore := SetVolumeNameForTest(filepath.VolumeName) // an earlier agent
			defer restore()
			first, err := m.RunBackupContext(t.Context(), nil)
			restore()
			if err != nil || !slices.Contains(fileNames(storedManifest(t, store, first).Files), `C:\/pagefile.sys`) {
				t.Fatalf("earlier agent: %+v, %v", first, err)
			}
			job, err := m.RunBackupContext(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			s := storedManifest(t, store, job)
			if got, want := fileNames(s.Files), below(`C:\/`, ordinaryFiles); !slices.Equal(got, want) {
				t.Errorf("holds %q, want %q", got, want)
			}
			if job.ReferencedFiles != len(ordinaryFiles) || job.Status != jobStatusCompleted || job.Warning != "" || s.IncompleteFiles != 0 {
				t.Errorf("reused %d, status %s, warning %q, incomplete %d", job.ReferencedFiles, job.Status, job.Warning, s.IncompleteFiles)
			}
		})
	}
}

type inventoryRun struct {
	paths    []string
	progress seedinventory.Progress
}

func listInventory(t *testing.T, state string, paths []string, shadows map[string]string) inventoryRun {
	t.Helper()
	var got inventoryRun
	err := NewBackupManager(BackupConfig{Paths: paths}).collectInventory(&inventoryRequest{
		ctx: t.Context(), stateDir: state, layout: "L", filter: "F", shadows: shadows,
		progress: func(p seedinventory.Progress) { got.progress = p },
		visit:    func(r seedinventory.Record) error { got.paths = append(got.paths, r.Path); return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(got.paths)
	return got
}

func TestInventoryLeavesOutWindowsSystemFiles(t *testing.T) {
	systemFileMachine(t)
	shadow := t.TempDir()
	bareDriveTree(t, shadow)
	systemFileTree(t, shadow)
	for name, shadows := range map[string]map[string]string{"live": nil, "shadow copy": {"C:": shadow}} {
		t.Run(name, func(t *testing.T) {
			paths := []string{`C:\`, `C:\/System Volume Information`, `C:\/pagefile.sys`}
			if shadows != nil {
				paths = []string{"C:", "C:/System Volume Information", "C:/pagefile.sys"}
			}
			got := listInventory(t, filepath.Join(t.TempDir(), "state"), paths, shadows)
			want := append(below("path_0/", ordinaryFiles), "path_1/tracking.log")
			if !slices.Equal(got.paths, want) {
				t.Errorf("inventory %q, want %q", got.paths, want)
			}
			if got.progress.SeedFilesInventoried != int64(len(want)) || got.progress.UnknownSubtrees != 0 {
				t.Errorf("progress %+v, want %d files", got.progress, len(want))
			}
		})
	}
}

// A list that an earlier agent saved stays in use, without these files.
func TestSavedInventoryDropsWindowsSystemFiles(t *testing.T) {
	systemFileMachine(t)
	state := filepath.Join(t.TempDir(), "state")
	paths := []string{`C:\`, `C:\/pagefile.sys`}
	saved := func() []byte {
		names, err := filepath.Glob(filepath.Join(state, "inventory-*", "cursor"))
		if err != nil || len(names) != 1 {
			t.Fatal(names, err)
		}
		data, err := os.ReadFile(names[0])
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	restore := SetVolumeNameForTest(filepath.VolumeName) // an earlier agent
	defer restore()
	old := listInventory(t, state, paths, nil)
	restore()
	if len(old.paths) != len(ordinaryFiles)+5 || !slices.Contains(old.paths, "path_1/pagefile.sys") {
		t.Fatalf("earlier agent listed %q", old.paths)
	}
	before := saved()
	settledFile(t, `C:\`, "later", "not in the saved list")
	got := listInventory(t, state, paths, nil)
	if want := below("path_0/", ordinaryFiles); !slices.Equal(got.paths, want) {
		t.Errorf("saved list gave %q, want %q", got.paths, want)
	}
	if !bytes.Equal(before, saved()) {
		t.Error("the saved list was made again")
	}
	wantBytes := int64(4 + 5 + 4*len("ordinary"))
	if got.progress.SeedFilesInventoried != int64(len(ordinaryFiles)) || got.progress.SeedBytesInventoried != wantBytes {
		t.Errorf("progress %+v, want %d files with %d bytes", got.progress, len(ordinaryFiles), wantBytes)
	}
}

// An update in the middle of a first backup: the series goes on where it was,
// and what it already holds of these files is no longer in the next part.
func TestSeedSeriesGoesOnWithoutWindowsSystemFiles(t *testing.T) {
	systemFileMachine(t)
	s := newSeriesServer(t, 0)
	s.root = `C:\`
	s.excludes = []string{"*.tmp"}
	restore := SetVolumeNameForTest(filepath.VolumeName) // an earlier agent
	defer restore()
	first := s.slice(t, 9, "", "objects")
	restore()
	held := fileNames(first.Files)
	if !slices.Contains(held, `C:\/pagefile.sys`) || len(held) != len(ordinaryFiles)+3 {
		t.Fatalf("earlier agent backed up %q", held)
	}
	second := s.slice(t, 10, "", "")
	if second.SeedExcludeFingerprint == "" || second.SeedExcludeFingerprint != first.SeedExcludeFingerprint || second.BackupIdentity != first.BackupIdentity {
		t.Errorf("selection changed: %q %q, was %q %q", second.SeedExcludeFingerprint, second.BackupIdentity, first.SeedExcludeFingerprint, first.BackupIdentity)
	}
	s.next.SliceKind = "reconcile"
	last := s.slice(t, 10, "", "")
	if last.CoverageKind != selectionComplete {
		t.Errorf("the series did not end: %s", last.CoverageKind)
	}
	for name, part := range map[string]*Snapshot{"second": second, "last": last} {
		if got, want := fileNames(part.Files), below(`C:\/`, ordinaryFiles); !slices.Equal(got, want) {
			t.Errorf("%s part holds %q, want %q", name, got, want)
		}
		if c := part.Coverage; len(c.Outstanding) != 0 || len(c.UnknownSubtrees) != 0 || part.IncompleteFiles != 0 {
			t.Errorf("%s part reports %+v, incomplete %d", name, c, part.IncompleteFiles)
		}
	}
	for _, f := range held {
		if n := s.writes[filepath.Base(f)+".gz"]; n > 2 {
			t.Errorf("%s uploaded %d times", f, n)
		}
	}
}

// A drive that holds nothing but a page file, with the local list gone. It is
// there, and its old page file must not be kept as if it were not.
func TestSeedDriveWithOnlyAPageFile(t *testing.T) {
	systemFileMachine(t)
	s := newSeriesServer(t, 0)
	s.root = `C:\`
	s.extraRoots = []string{t.TempDir()}
	other := settledFile(t, s.extraRoots[0], "other", "x")
	restore := SetVolumeNameForTest(filepath.VolumeName) // an earlier agent
	defer restore()
	s.slice(t, 20, "", "")
	restore()
	if err := errors.Join(os.RemoveAll(`C:\/Data`), os.RemoveAll(`C:\/Users`), os.RemoveAll(`C:\/System Volume Information`), os.RemoveAll(`C:\/swapfile.sys`),
		os.RemoveAll(filepath.Join(s.stage, "seed"))); err != nil {
		t.Fatal(err)
	}
	s.next.SliceKind = "reconcile"
	last := s.slice(t, 20, "", "")
	if got := fileNames(last.Files); !slices.Equal(got, []string{other}) || len(last.Coverage.UnknownSubtrees) != 0 {
		t.Errorf("holds %q, unknown %q", got, last.Coverage.UnknownSubtrees)
	}
}
