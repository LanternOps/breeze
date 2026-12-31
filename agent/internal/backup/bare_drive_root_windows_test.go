//go:build windows

package backup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/backup/vss"
)

// bareDrive gives a temporary folder its own drive letter, as `subst` does,
// and makes a folder of it the current directory. The bare letter then names
// that folder, as it names System32 for the service (#13810). It returns the
// letter (`X:`) and the folder behind it.
func bareDrive(t *testing.T) (drive, dir string) {
	t.Helper()
	dir = t.TempDir()
	settledFile(t, mkdirs(t, filepath.Join(dir, "cwd")), "System32file", "in the current directory")
	settledFile(t, mkdirs(t, filepath.Join(dir, "Data")), "f", "data")
	// Sorts before `Data\f` by live name and after `Data/f` by snapshot name.
	settledFile(t, mkdirs(t, filepath.Join(dir, "Data2")), "h", "data2")

	used, err := windows.GetLogicalDrives()
	if err != nil {
		t.Fatal(err)
	}
	for letter := byte('Z'); letter > 'F' && drive == ""; letter-- {
		if used&(1<<(letter-'A')) == 0 {
			drive = string(letter) + ":"
		}
	}
	if drive == "" {
		t.Fatal("no free drive letter")
	}
	name, err := windows.UTF16PtrFromString(drive)
	if err != nil {
		t.Fatal(err)
	}
	target, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.DefineDosDevice(0, name, target); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := windows.DefineDosDevice(windows.DDD_REMOVE_DEFINITION, name, nil); err != nil {
			t.Error(err)
		}
	})
	t.Chdir(drive + `\cwd`)
	if _, err := os.Stat(drive + "System32file"); err != nil {
		t.Fatalf("%s does not name the current directory, so this test proves nothing: %v", drive, err)
	}
	return drive, dir
}

func bareDriveNames(drive string) []string {
	return []string{drive + `\Data2\h`, drive + `\Data\f`, drive + `\cwd\System32file`}
}

// earlierAgent makes the runs until the returned func walk a bare drive letter
// as written, which is what released agents do.
func earlierAgent() (restore func()) {
	return SetVolumeNameForTest(func(string) string { return "" })
}

func TestBareDriveOnWindowsNamesAreTheSameWithAndWithoutAShadowCopy(t *testing.T) {
	for _, pass := range eachFilePass {
		for name, spell := range map[string]func(string) string{
			"upper case":    func(d string) string { return d },
			"lower case":    strings.ToLower,
			"device prefix": func(d string) string { return `\\?\` + d },
		} {
			t.Run(pass+"/"+name, func(t *testing.T) {
				drive, dir := bareDrive(t)
				selection := spell(drive)
				t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
				want := bareDriveNames(selection)
				// The agent's own folder is on the drive and never backed up.
				settledFile(t, privateStreamStage(t, dir), "own", "private")
				stage := drive + `\private`
				store := newMockProvider()
				cfg := BackupConfig{Provider: store, Paths: []string{selection}, StagingDir: stage, AgentID: "agent"}
				shadowed := cfg
				shadowed.VSSEnabled = true
				shadowed.VSSProvider = &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{selection: dir}}}

				job, err := NewBackupManager(shadowed).RunBackupContext(t.Context(), nil)
				if err != nil {
					t.Fatal(err)
				}
				if got := fileNames(storedManifest(t, store, job).Files); !slices.Equal(got, want) {
					t.Fatalf("with a shadow copy: %q, want %q", got, want)
				}
				job, err = NewBackupManager(cfg).RunBackupContext(t.Context(), nil)
				if err != nil {
					t.Fatal(err)
				}
				if got := fileNames(storedManifest(t, store, job).Files); !slices.Equal(got, want) {
					t.Errorf("without a shadow copy: %q, want %q", got, want)
				}
				if job.ReferencedFiles != len(want) {
					t.Errorf("reused %d of %d files of the run with a shadow copy", job.ReferencedFiles, len(want))
				}
			})
		}
	}
}

func TestBareDriveOnWindowsReplacesABackupOfTheCurrentDirectory(t *testing.T) {
	for _, pass := range eachFilePass {
		t.Run(pass, func(t *testing.T) {
			drive, _ := bareDrive(t)
			t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
			store := newMockProvider()
			m := NewBackupManager(BackupConfig{Provider: store, Paths: []string{drive}, StagingDir: t.TempDir(), AgentID: "agent"})
			restore := earlierAgent()
			defer restore()
			job, err := m.RunBackupContext(t.Context(), nil)
			restore()
			if err != nil {
				t.Fatal(err)
			}
			if got, want := fileNames(storedManifest(t, store, job).Files), []string{drive + "System32file"}; !slices.Equal(got, want) {
				t.Fatalf("an earlier agent backed up %q, want %q", got, want)
			}
			job, err = m.RunBackupContext(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			if got, want := fileNames(storedManifest(t, store, job).Files), bareDriveNames(drive); !slices.Equal(got, want) || job.ReferencedFiles != 0 {
				t.Errorf("backed up %q, %d reused; want %q, all uploaded", got, job.ReferencedFiles, want)
			}
		})
	}
}

// `X:\` never changed, so a run of it through the same shadow copy is what a
// run of `X:` wrote before, apart from the identity.
func TestBareDriveOnWindowsShadowManifestIsUnchanged(t *testing.T) {
	drive, dir := bareDrive(t)
	manifest := func(selection string) string {
		store := newMockProvider()
		job, err := NewBackupManager(BackupConfig{Provider: store, Paths: []string{selection}, StagingDir: t.TempDir(), AgentID: "agent", VSSEnabled: true,
			VSSProvider: &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{drive: dir}}}}).RunBackupContext(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		s := storedManifest(t, store, job)
		if want := "*backup.mockProvider|" + selection + "|agent|file"; s.BackupIdentity != want {
			t.Errorf("identity %q, want %q", s.BackupIdentity, want)
		}
		s.BackupIdentity, s.Timestamp = "", time.Time{}
		data, err := json.Marshal(s)
		if err != nil {
			t.Fatal(err)
		}
		return strings.ReplaceAll(string(data), s.ID, "ID")
	}
	if got, want := manifest(drive), manifest(drive+`\`); got != want {
		t.Errorf("manifest of %s:\n%s\nwant\n%s", drive, got, want)
	}
}

func TestBareDriveOnWindowsSeedSeriesCoversTheDrive(t *testing.T) {
	drive, _ := bareDrive(t)
	s := newSeriesServer(t, 0)
	s.root = drive
	restore := earlierAgent()
	defer restore()
	first := s.slice(t, 10, "", "")
	restore()
	if got, want := fileNames(first.Files), []string{drive + "System32file"}; !slices.Equal(got, want) {
		t.Fatalf("an earlier agent backed up %q, want %q", got, want)
	}
	settledFile(t, drive+`\Data`, "x.tmp", "later excluded")
	if got := fileNames(s.slice(t, 10, "", "").Files); !slices.Contains(got, drive+`\Data\x.tmp`) {
		t.Fatalf("second slice holds %q", got)
	}
	s.excludes = []string{"*.tmp"}
	s.next.SliceKind = "reconcile"
	last := s.slice(t, 10, "", "")
	want := bareDriveNames(drive)
	if got := fileNames(last.Files); last.CoverageKind != selectionComplete || !slices.Equal(got, want) {
		t.Errorf("%s holds %q, want %q", last.CoverageKind, got, want)
	}
	// The order of the entries, too, is what it always was: by live name.
	var order []string
	for _, f := range last.Files {
		if f.HasContent() {
			order = append(order, journalEntryKey(f))
		}
	}
	if !slices.Equal(order, want) {
		t.Errorf("entries in order %q, want %q", order, want)
	}
}

// A slice without a shadow copy continues one that had it: every file goes
// up once.
func TestBareDriveOnWindowsSeedSeriesContinuesWithoutAShadowCopy(t *testing.T) {
	drive, dir := bareDrive(t)
	s := newSeriesServer(t, 0)
	s.root = drive
	s.vss = &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{drive: dir}}}
	if got := fileNames(s.slice(t, 1, "", "").Files); len(got) != 1 {
		t.Fatalf("first slice holds %q, want one file", got)
	}
	s.vss = nil
	if got, want := fileNames(s.slice(t, 10, "", "").Files), bareDriveNames(drive); !slices.Equal(got, want) {
		t.Errorf("series holds %q, want %q", got, want)
	}
	s.once(t, 3)
}
