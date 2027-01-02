package backup

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
	"github.com/breeze-rmm/agent/internal/backup/vss"
)

// A selection written as a bare drive letter (#13810). On Windows `C:` is the
// current directory of the process on that drive, for the service normally
// System32. bareDriveMachine models that on any host: the working directory
// holds a folder named `C:` (the wrong folder, what a walk of the string as
// written reads) and one named `C:\` (the root of the drive). The real path
// rules are covered by bare_drive_root_windows_test.go.
func bareDriveMachine(t *testing.T) {
	t.Helper()
	skipOnWindows(t)
	withWindowsVolumeName(t)
	t.Chdir(t.TempDir())
	settledFile(t, mkdirs(t, `C:`), "System32file", "wrong folder")
	bareDriveTree(t, `C:\`)
}

// skipOnWindows runs before any subtest: a parent whose subtests all skip
// still counts as passed.
func skipOnWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("a drive letter is real here, see bare_drive_root_windows_test.go")
	}
}

// bareDriveTree fills the root of a drive, or the shadow copy of one.
func bareDriveTree(t *testing.T, root string) {
	t.Helper()
	for _, name := range []string{
		settledFile(t, mkdirs(t, filepath.Join(root, "Data")), "f", "data"),
		settledFile(t, mkdirs(t, filepath.Join(root, "Users", "a")), "g", "users"),
	} {
		if err := os.Chmod(name, 0o644); err != nil { // whatever the umask
			t.Fatal(err)
		}
	}
}

func mkdirs(t *testing.T, dir string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

var (
	bareDriveLive = []string{`C:\/Data/f`, `C:\/Users/a/g`}
	eachFilePass  = []string{"streaming", "inmemory"}
)

// fileNames are the names the next run looks files up under.
func fileNames(files []SnapshotFile) []string {
	var names []string
	for _, f := range files {
		if f.HasContent() {
			names = append(names, journalEntryKey(f))
		}
	}
	slices.Sort(names)
	return names
}

func storedManifest(t *testing.T, store *mockProvider, job *BackupJob) *Snapshot {
	t.Helper()
	if job == nil || job.Snapshot == nil {
		t.Fatalf("no snapshot: %+v", job)
	}
	var s Snapshot
	if err := json.Unmarshal(store.files[path.Join(snapshotRootDir, job.Snapshot.ID, snapshotManifestKey)], &s); err != nil {
		t.Fatal(err)
	}
	return &s
}

func TestBareDriveSelectionCoversTheDriveWithoutAShadowCopy(t *testing.T) {
	skipOnWindows(t)
	for _, pass := range eachFilePass {
		for name, vssProvider := range map[string]*fakeVSSProvider{
			"VSS off":               nil,
			"shadow copy failed":    {createErr: errors.New("no shadow copy")},
			"other volume shadowed": {session: &vss.VSSSession{ShadowPaths: map[string]string{"D:": "/none"}}},
		} {
			t.Run(pass+"/"+name, func(t *testing.T) {
				bareDriveMachine(t)
				t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
				t.Cleanup(setUploadRetryDelayForTest(0))
				createTempFile(t, `C:\`, "x.tmp", "excluded")
				settledFile(t, mkdirs(t, `C:\/Data/cache`), "c", "excluded")
				cfg := BackupConfig{Provider: newMockProvider(), Paths: []string{"C:"}, StagingDir: t.TempDir(), AgentID: "agent"}
				if vssProvider != nil {
					cfg.VSSEnabled, cfg.VSSProvider = true, vssProvider
				}
				m := NewBackupManager(cfg)
				job, err := m.RunBackupContext(t.Context(), []string{"*.tmp", "/Data/cache"})
				if err != nil {
					t.Fatal(err)
				}
				s := storedManifest(t, cfg.Provider.(*mockProvider), job)
				if got := fileNames(s.Files); !slices.Equal(got, bareDriveLive) {
					t.Errorf("backed up %q, want the whole drive %q", got, bareDriveLive)
				}
				if want := "*backup.mockProvider|C:|agent|file"; s.BackupIdentity != want {
					t.Errorf("identity %q, want %q as configured", s.BackupIdentity, want)
				}
				if vssProvider != nil && !slices.Equal(vssProvider.requestedVolumes, []string{"C:"}) {
					t.Errorf("requested volumes %q", vssProvider.requestedVolumes)
				}
				if vssProvider != nil && vssProvider.session != nil && !strings.Contains(job.Warning, `read from the live volume, not the VSS shadow copy: C:\`) {
					t.Errorf("no live read warning: %q", job.Warning)
				}
			})
		}
	}
}

// A machine whose last backup held only the wrong folder: that backup is the
// base, and the interrupted run after it left a journal. Neither may stand in
// for a file of the drive, and none of the old names may survive.
func TestBareDriveSelectionReplacesABackupOfTheWrongFolder(t *testing.T) {
	skipOnWindows(t)
	for _, pass := range eachFilePass {
		t.Run(pass, func(t *testing.T) {
			bareDriveMachine(t)
			t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
			store := newMockProvider()
			m := NewBackupManager(BackupConfig{Provider: store, Paths: []string{"C:"}, StagingDir: t.TempDir(), AgentID: "agent"})
			// The names a Windows walk of the current directory recorded.
			// The first one still resolves, relative to that directory.
			old := []SnapshotFile{
				{SourcePath: "C:System32file", BackupPath: "snapshots/old/files/path_0/System32file.gz", Size: 12, ModTime: time.Now()},
				{SourcePath: `C:drivers\etc\hosts`, BackupPath: "snapshots/old/files/path_0/drivers/etc/hosts.gz", Size: 3, ModTime: time.Now()},
			}
			for _, f := range old {
				store.files[f.BackupPath] = []byte("old")
			}
			storeManifest(t, store, &Snapshot{ID: "old", BackupIdentity: m.runBackupIdentity(), Timestamp: time.Now().Add(-time.Hour), Files: old, Size: 15})
			seedBrokeredJournal(t, defaultTestJournal(t), backupIdentity(store, m.config.Paths), "snapshot-interrupted", "", "", old...)

			job, err := m.RunBackupContext(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			s := storedManifest(t, store, job)
			if got := fileNames(s.Files); !slices.Equal(got, bareDriveLive) {
				t.Errorf("backed up %q, want %q", got, bareDriveLive)
			}
			if job.ReferencedFiles != 0 {
				t.Errorf("reused %d entries of the wrong folder", job.ReferencedFiles)
			}
			for _, f := range s.Files {
				if f.HasContent() && !strings.HasPrefix(f.BackupPath, path.Join(snapshotRootDir, s.ID)+"/") {
					t.Errorf("%s was not uploaded by this run: %s", f.SourcePath, f.BackupPath)
				}
			}

			// The run after that has a base with the right names.
			next, err := m.RunBackupContext(t.Context(), nil)
			if err != nil || next.ReferencedFiles != len(bareDriveLive) {
				t.Errorf("next run: %+v, %v; want everything reused", next, err)
			}
		})
	}
}

var (
	jsonTime   = regexp.MustCompile(`"\d{4}-\d\d-\d\dT[^"]*"`)
	jsonOwner  = regexp.MustCompile(`"owner":\{[^}]*\}`)
	jsonDigest = regexp.MustCompile(`"sha256":"\w{64}","size":\d+`) // of the manifest, which holds a timestamp
)

// A run with a shadow copy already covered the drive. Its identity, object
// keys, manifest and journal must stay what released agents write, or every
// such machine uploads everything again.
func TestBareDriveSelectionWithAShadowCopyIsUnchanged(t *testing.T) {
	const wantIdentity = "*backup.mockProvider|C:|agent|file"
	const wantJournalName = "backup-journal-7a2d60c6138e9135.jsonl"
	const wantF = `{"sourcePath":"SHADOW/Data/f","backupPath":"snapshots/ID/files/path_0/Data/f.gz","size":4,"modTime":"TIME","checksum":"3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7","mode":420,"originalPath":"C:/Data/f","modeBits":420,"owner":OWNER}`
	const wantG = `{"sourcePath":"SHADOW/Users/a/g","backupPath":"snapshots/ID/files/path_0/Users/a/g.gz","size":5,"modTime":"TIME","checksum":"7dfb4cf67742cb0660305e56ef816c53fcec892cae7f6ee39b75f34e659d672c","mode":420,"originalPath":"C:/Users/a/g","modeBits":420,"owner":OWNER}`
	const wantManifest = `{"id":"ID","timestamp":"TIME","files":[` + wantF + `,` + wantG + `],"size":9,"formatVersion":3,"backupIdentity":"*backup.mockProvider|C:|agent|file"}` + "\n"
	const wantJournal = `{"snapshotId":"ID","createdAt":"TIME","identity":"*backup.mockProvider|C:","formatVersion":2}
{"headerUpdate":{"snapshotId":"ID","createdAt":"TIME","identity":"*backup.mockProvider|C:","formatVersion":2,"verificationAware":true}}
{"headerUpdate":{"snapshotId":"ID","createdAt":"TIME","identity":"*backup.mockProvider|C:","formatVersion":2,"verificationAware":true}}
{"headerUpdate":{"snapshotId":"ID","createdAt":"TIME","identity":"*backup.mockProvider|C:","formatVersion":2,"baseDecided":true,"verificationAware":true}}
` + wantF + `
` + wantG + `
{"headerUpdate":{"snapshotId":"ID","createdAt":"TIME","identity":"*backup.mockProvider|C:","formatVersion":2,"baseDecided":true,"publishedObjects":[{"role":"manifest","key":"snapshots/ID/manifest.json","sha256":"DIGEST","size":SIZE}],"verificationAware":true}}
`
	skipOnWindows(t)
	for _, pass := range eachFilePass {
		t.Run(pass, func(t *testing.T) {
			bareDriveMachine(t)
			t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
			defer setUploadConcurrencyForTest(1)()
			defer setJournalRemoveFnForTest(func(string) error { return nil })()
			shadow := t.TempDir()
			bareDriveTree(t, shadow)
			store := newMockProvider()
			m := NewBackupManager(BackupConfig{Provider: store, Paths: []string{"C:"}, AgentID: "agent", VSSEnabled: true,
				VSSProvider: &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{"C:": shadow}}}})
			m.seedJournalForTest = privateStreamStage(t, t.TempDir())
			job, err := m.RunBackupContext(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			if got := m.runBackupIdentity(); got != wantIdentity {
				t.Errorf("identity %q, want %q", got, wantIdentity)
			}
			normal := func(data []byte) string {
				s := jsonTime.ReplaceAllString(string(data), `"TIME"`)
				s = jsonOwner.ReplaceAllString(s, `"owner":OWNER`)
				s = jsonDigest.ReplaceAllString(s, `"sha256":"DIGEST","size":SIZE`)
				return strings.NewReplacer(job.Snapshot.ID, "ID", shadow, "SHADOW").Replace(s)
			}
			journal, err := fs.Glob(os.DirFS(m.seedJournalForTest), "*.jsonl")
			if err != nil || len(journal) != 1 {
				t.Fatalf("journals %q, %v", journal, err)
			}
			if journal[0] != wantJournalName {
				t.Errorf("journal name %q, want %q", journal[0], wantJournalName)
			}
			lines, err := os.ReadFile(filepath.Join(m.seedJournalForTest, journal[0]))
			if err != nil {
				t.Fatal(err)
			}
			if got := normal(lines); got != wantJournal {
				t.Errorf("journal changed:\n got %s\nwant %s", got, wantJournal)
			}
			if got := normal(store.files[path.Join(snapshotRootDir, job.Snapshot.ID, snapshotManifestKey)]); got != wantManifest {
				t.Errorf("manifest changed:\n got %s\nwant %s", got, wantManifest)
			}
		})
	}
}

func TestDriveRoot(t *testing.T) {
	defer SetVolumeNameForTest(windowsVolumeName2)()
	for in, want := range map[string]string{
		`C:`: `C:\`, `c:`: `c:\`, `\\?\C:`: `\\?\C:\`, `\\?\c:`: `\\?\c:\`, `\\.\C:`: `\\.\C:\`, `//?/C:`: `//?/C:\`,
		// Everything else stays as configured.
		`C:\`: `C:\`, `C:/`: `C:/`, `C:\Users`: `C:\Users`, `C:foo`: `C:foo`, `C:foo\bar`: `C:foo\bar`, `C:.`: `C:.`,
		`\\?\C:\`: `\\?\C:\`, `\\?\C:\Users`: `\\?\C:\Users`, `\\h\c:`: `\\h\c:`, `\\server\share`: `\\server\share`,
		`\\?\UNC\server\share`: `\\?\UNC\server\share`, `\\?\Volume{0b7f3c2e}`: `\\?\Volume{0b7f3c2e}`,
		`1:`: `1:`, `:`: `:`, ``: ``, `Data`: `Data`, `\Data`: `\Data`, `/`: `/`, `/srv/C:`: `/srv/C:`,
	} {
		if got := driveRoot(in); got != want {
			t.Errorf("driveRoot(%q) = %q, want %q", in, got, want)
		}
	}
}

// Off Windows `C:` is an ordinary folder name.
func TestDriveRootIsWindowsOnly(t *testing.T) {
	skipOnWindows(t)
	paths := []string{"C:", `\\?\C:`, "/srv/C:"}
	if got, _ := walkRoots(paths, nil); !slices.Equal(got, paths) {
		t.Errorf("roots %q, want %q", got, paths)
	}
}

// The agent's own checkpoint folders stay out of a walk that spells the drive
// with a device prefix, read live or through a shadow copy.
func TestBareDeviceDriveExcludesTheAgentsOwnFolders(t *testing.T) {
	defer SetVolumeNameForTest(windowsVolumeName2)()
	dirs := []string{`C:\Breeze\journal`, `D:\scratch`}
	for _, tc := range []struct {
		roots []string
		want  []string
	}{
		{[]string{`C:`, `D:\x`, `\\server\share`, `/`}, dirs},
		{[]string{`\\?\c:`, `\\?\C:`, `\\?\C:\Users`}, append(slices.Clone(dirs), `\\?\C:\Breeze\journal`)},
		{[]string{`\\?\D:`, `\\?\E:`}, append(slices.Clone(dirs), `\\?\D:\scratch`)},
	} {
		if got := withDeviceForms(slices.Clip(slices.Clone(dirs)), tc.roots); !slices.Equal(got, tc.want) {
			t.Errorf("%q: %q, want %q", tc.roots, got, tc.want)
		}
	}
	m := NewBackupManager(BackupConfig{Paths: []string{`\\?\C:`}, StagingDir: `C:\Breeze\journal`})
	got := withJournalShadows(m.runExclusions(t.Context()), map[string]string{`\\?\C:`: `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7`})
	for _, want := range []string{`\\?\C:\Breeze\journal`, `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7\Breeze\journal`} {
		if !slices.Contains(got, want) {
			t.Errorf("exclusions %q miss %q", got, want)
		}
	}
}

// Manifests of a first backup record which exclusions they were built with.
func TestBareDriveSeedFingerprintUsesTheConfiguredPath(t *testing.T) {
	bareDriveMachine(t)
	w, err := openWalkSpool(privateStreamStage(t, t.TempDir()), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = w.Close() }()
	c := newSeedCheckpoint(w.Dir, 0, []string{"C:"}, []string{"*.tmp"})
	defer func() { _ = c.entries.Close() }()
	want := fmt.Sprintf("%x", sha256.Sum256(fmt.Appendf(nil, "%t %q %q", c.exclude.caseInsensitive, []string{"C:"}, []string{"*.tmp"})))
	if got := c.excludeFingerprint(); got != want {
		t.Errorf("fingerprint %s, want %s", got, want)
	}
}

// The inventory of a first backup outlives a slice. One that an earlier agent
// took of the wrong folder must not decide what the drive still lacks.
func TestBareDriveSeedInventoryListsTheDrive(t *testing.T) {
	bareDriveMachine(t)
	m := NewBackupManager(BackupConfig{Paths: []string{"C:"}})
	var got []string
	req := &inventoryRequest{ctx: t.Context(), stateDir: filepath.Join(t.TempDir(), "state"), layout: "L", filter: "F",
		visit: func(r seedinventory.Record) error { got = append(got, r.Path); return nil }}
	restore := SetVolumeNameForTest(filepath.VolumeName) // an earlier agent
	defer restore()
	err := m.collectInventory(req)
	restore()
	if want := []string{"path_0/System32file"}; err != nil || !slices.Equal(got, want) {
		t.Fatalf("earlier agent listed %q, %v; want %q", got, err, want)
	}
	got = nil
	if err := m.collectInventory(req); err != nil {
		t.Fatal(err)
	}
	slices.Sort(got)
	if want := []string{"path_0/Data/f", "path_0/Users/a/g"}; !slices.Equal(got, want) {
		t.Fatalf("inventory %q, want %q", got, want)
	}
	files, err := m.collectBackupFiles()
	if err != nil || len(files) == 0 || !strings.HasPrefix(files[0].sourcePath, `C:\`) {
		t.Fatalf("collected %+v, %v", files, err)
	}
}

// A first backup whose first slice an earlier agent took of the wrong folder:
// the following slices upload the drive, the closing one drops the old
// entries, and a later exclusion also applies to what was carried so far.
func TestBareDriveSeedSeriesCoversTheDrive(t *testing.T) {
	bareDriveMachine(t)
	s := newSeriesServer(t, 0)
	s.root = "C:"
	restore := SetVolumeNameForTest(filepath.VolumeName) // an earlier agent
	defer restore()
	first := s.slice(t, 10, "", "")
	restore()
	if got := fileNames(first.Files); len(got) != 1 || !strings.HasSuffix(got[0], "System32file") {
		t.Fatalf("earlier agent backed up %q", got)
	}
	settledFile(t, `C:\`, "x.tmp", "later excluded")
	if got := fileNames(s.slice(t, 10, "", "").Files); !slices.Contains(got, `C:\/Data/f`) || !slices.Contains(got, `C:\/x.tmp`) {
		t.Fatalf("second slice holds %q", got)
	}
	s.excludes = []string{"*.tmp"}
	if got := fileNames(s.slice(t, 10, "", "").Files); slices.Contains(got, `C:\/x.tmp`) {
		t.Errorf("an excluded entry was carried: %q", got)
	}
	s.next.SliceKind = "reconcile"
	last := s.slice(t, 10, "", "")
	if got := fileNames(last.Files); last.CoverageKind != selectionComplete || !slices.Equal(got, bareDriveLive) {
		t.Errorf("%s holds %q, want %q", last.CoverageKind, got, bareDriveLive)
	}
}

// The base of a first backup is the only record of its roots when the local
// inventory is gone. A drive that suddenly lists nothing must not read as
// "every file was deleted".
func TestBareDriveSeedProtectsAnEmptyDrive(t *testing.T) {
	bareDriveMachine(t)
	s := newSeriesServer(t, 0)
	s.root = "C:"
	s.slice(t, 10, "", "")
	if err := errors.Join(os.RemoveAll(`C:\`), os.Mkdir(`C:\`, 0o755), os.RemoveAll(filepath.Join(s.stage, "seed"))); err != nil {
		t.Fatal(err)
	}
	s.next.SliceKind = "reconcile"
	last := s.slice(t, 10, "", "")
	if got := fileNames(last.Files); !slices.Equal(got, bareDriveLive) || !slices.Contains(last.Coverage.UnknownSubtrees, `C:\`) {
		t.Errorf("holds %q, unknown %q; want the earlier files kept", got, last.Coverage.UnknownSubtrees)
	}
}

// A slice that reads a shadow copy lists the whole drive too.
func TestBareDriveSeedSliceWithAShadowCopy(t *testing.T) {
	bareDriveMachine(t)
	s := newSeriesServer(t, 0)
	s.root = "C:"
	shadow := t.TempDir()
	bareDriveTree(t, shadow)
	s.vss = &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{"C:": shadow}}}
	first := s.slice(t, 10, "", "")
	if got, want := fileNames(first.Files), []string{"C:/Data/f", "C:/Users/a/g"}; !slices.Equal(got, want) || first.Coverage.RootViews["path_0"] != "shadow" {
		t.Errorf("slice holds %q, %v; want %q from the shadow copy", got, first.Coverage.RootViews, want)
	}
}
