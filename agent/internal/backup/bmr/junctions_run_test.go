package bmr

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// #13338: bmr-recover read the manifest's files and never its "junctions"
// array, so a recovery finished "completed" with no word about the junctions
// it left out. These tests drive RunRecoveryContext end to end with a
// manifest written by the real writer type (backup.Snapshot).

// buildJunctionManifestFixture uploads one ordinary file plus junctions.
func buildJunctionManifestFixture(t *testing.T, provider *providers.LocalProvider, snapshotID string, junctions []backup.SnapshotJunction) {
	t.Helper()
	srcPath := filepath.Join(t.TempDir(), "data.txt")
	content := []byte("ordinary file content")
	if err := os.WriteFile(srcPath, content, 0o644); err != nil {
		t.Fatalf("write source file: %v", err)
	}
	backupPath := path.Join("snapshots", snapshotID, "files", "data.txt.gz")
	if err := provider.Upload(srcPath, backupPath); err != nil {
		t.Fatalf("upload snapshot file: %v", err)
	}
	manifest := backup.Snapshot{
		ID: snapshotID,
		Files: []backup.SnapshotFile{
			{SourcePath: filepath.Join(t.TempDir(), "data.txt"), BackupPath: backupPath, Size: int64(len(content))},
		},
		Junctions: junctions,
		Size:      int64(len(content)),
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	manifestFile := filepath.Join(t.TempDir(), "manifest.json")
	if err := os.WriteFile(manifestFile, data, 0o644); err != nil {
		t.Fatalf("write manifest fixture: %v", err)
	}
	if err := provider.Upload(manifestFile, path.Join("snapshots", snapshotID, "manifest.json")); err != nil {
		t.Fatalf("upload manifest: %v", err)
	}
}

func profileJunctions() []backup.SnapshotJunction {
	mod := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	return []backup.SnapshotJunction{
		{SourcePath: `C:\Users\a\Documents\My Music`, Target: `C:\Users\a\Music`, ModTime: mod, WinAttrs: 6},
		{SourcePath: `C:\Users\a\Application Data`, Target: `C:\Users\a\AppData\Roaming`, ModTime: mod, WinAttrs: 6},
	}
}

func junctionWarnings(warnings []string) []string {
	var out []string
	for _, w := range warnings {
		if strings.Contains(strings.ToLower(w), "junction") {
			out = append(out, w)
		}
	}
	return out
}

// A Windows manifest recovered on Linux/macOS: the junctions cannot exist
// there, so the run warns (count + names) and the status is not degraded.
func TestRunRecoveryContext_JunctionsOnNonWindowsHost_Warn(t *testing.T) {
	withRecoverHost(t, "linux")
	calls := stubJunctionInstall(t, nil)
	provider := privateTestLocalProvider(t, t.TempDir())
	buildJunctionManifestFixture(t, provider, "snap-junctions-linux", profileJunctions())

	res, err := RunRecoveryContext(context.Background(), RecoveryConfig{SnapshotID: "snap-junctions-linux"}, provider)
	if err != nil {
		t.Fatalf("RunRecoveryContext: %v", err)
	}
	got := junctionWarnings(res.Warnings)
	if len(got) != 1 {
		t.Fatalf("junction warnings = %q, want exactly one summary", got)
	}
	for _, want := range []string{"2 junction(s)", `C:\Users\a\Documents\My Music`, `C:\Users\a\Application Data`, "Windows"} {
		if !strings.Contains(got[0], want) {
			t.Fatalf("warning %q does not mention %q", got[0], want)
		}
	}
	if res.Status != "completed" || res.FailedFiles != 0 || res.Error != "" {
		t.Fatalf("result = %+v, want completed with no failure (a warning, never an error, off Windows)", res)
	}
	if len(*calls) != 0 {
		t.Fatalf("junction install ran off Windows: %v", *calls)
	}
}

// No junctions in the manifest: no junction warning at all.
func TestRunRecoveryContext_NoJunctions_NoJunctionWarning(t *testing.T) {
	for _, host := range []string{"linux", "windows"} {
		t.Run(host, func(t *testing.T) {
			withRecoverHost(t, host)
			calls := stubJunctionInstall(t, nil)
			provider := privateTestLocalProvider(t, t.TempDir())
			buildJunctionManifestFixture(t, provider, "snap-no-junctions", nil)

			res, err := RunRecoveryContext(context.Background(), RecoveryConfig{SnapshotID: "snap-no-junctions"}, provider)
			if err != nil {
				t.Fatalf("RunRecoveryContext: %v", err)
			}
			if got := junctionWarnings(res.Warnings); len(got) != 0 {
				t.Fatalf("junction warnings = %q on a manifest without junctions", got)
			}
			if res.Status != "completed" || res.FilesRestored != 1 {
				t.Fatalf("result = %+v, want the one file restored, completed", res)
			}
			if len(*calls) != 0 {
				t.Fatalf("junction install ran with no junctions: %v", *calls)
			}
		})
	}
}

// On Windows an in-place recovery recreates each junction at its original
// path, pointing at its recorded target, after the files.
func TestRunRecoveryContext_WindowsHost_RecreatesJunctionsInPlace(t *testing.T) {
	withRecoverHost(t, "windows")
	calls := stubJunctionInstall(t, nil)
	along := stubReparseWalk(t, nil)
	provider := privateTestLocalProvider(t, t.TempDir())
	buildJunctionManifestFixture(t, provider, "snap-junctions-win", profileJunctions())

	res, err := RunRecoveryContext(context.Background(), RecoveryConfig{SnapshotID: "snap-junctions-win"}, provider)
	if err != nil {
		t.Fatalf("RunRecoveryContext: %v", err)
	}
	want := []junctionCall{
		{base: `C:\`, relative: `Users\a\Documents\My Music`, target: `C:\Users\a\Music`, attrs: 6},
		{base: `C:\`, relative: `Users\a\Application Data`, target: `C:\Users\a\AppData\Roaming`, attrs: 6},
	}
	if len(*calls) != len(want) {
		t.Fatalf("install calls = %+v, want %+v", *calls, want)
	}
	for i := range want {
		if (*calls)[i] != want[i] {
			t.Fatalf("install call %d = %+v, want %+v", i, (*calls)[i], want[i])
		}
	}
	if len(*along) != 0 {
		t.Fatalf("reparse walk ran for targets kept as recorded: %v", *along)
	}
	if res.Status != "completed" || res.FilesRestored != 3 || res.FailedFiles != 0 {
		t.Fatalf("result = %+v, want 1 file + 2 junctions restored, completed", res)
	}
	if got := junctionWarnings(res.Warnings); len(got) != 0 {
		t.Fatalf("junction warnings = %q, want none when every junction was recreated", got)
	}
}

// A junction that cannot be created is a failure: counted, named, and the
// run is partial with a terminal reason, never completed.
func TestRunRecoveryContext_WindowsHost_JunctionInstallFailureIsPartial(t *testing.T) {
	withRecoverHost(t, "windows")
	stubJunctionInstall(t, errors.New(`Users\a\Documents\My Music exists and is not a junction`))
	stubReparseWalk(t, nil)
	provider := privateTestLocalProvider(t, t.TempDir())
	buildJunctionManifestFixture(t, provider, "snap-junctions-fail", profileJunctions()[:1])

	res, err := RunRecoveryContext(context.Background(), RecoveryConfig{SnapshotID: "snap-junctions-fail"}, provider)
	if err != nil {
		t.Fatalf("RunRecoveryContext: %v", err)
	}
	if res.Status != "partial" || res.FailedFiles != 1 || res.FilesRestored != 1 {
		t.Fatalf("result = %+v, want partial with the junction counted as failed", res)
	}
	if !strings.Contains(res.Error, "junction") {
		t.Fatalf("error = %q, want it to name the junction failure", res.Error)
	}
	got := strings.Join(junctionWarnings(res.Warnings), "\n")
	if !strings.Contains(got, `C:\Users\a\Documents\My Music`) || !strings.Contains(got, "not a junction") {
		t.Fatalf("warnings %q do not name the junction and the reason", got)
	}
}

type junctionCall struct {
	base, relative, target string
	attrs                  uint32
}

// stubJunctionInstall replaces the securefs junction install with a recorder
// that returns err.
func stubJunctionInstall(t *testing.T, err error) *[]junctionCall {
	t.Helper()
	var calls []junctionCall
	orig := installJunctionFn
	installJunctionFn = func(base, relative, target string, attrs uint32) ([]error, error) {
		calls = append(calls, junctionCall{base: base, relative: relative, target: target, attrs: attrs})
		return nil, err
	}
	t.Cleanup(func() { installJunctionFn = orig })
	return &calls
}

// stubReparseWalk replaces securefs.EnsureNoReparsePointsAlong with a
// recorder that returns err.
func stubReparseWalk(t *testing.T, err error) *[]string {
	t.Helper()
	var calls []string
	orig := reparseWalkFn
	reparseWalkFn = func(base, relative string) error {
		calls = append(calls, base+"|"+relative)
		return err
	}
	t.Cleanup(func() { reparseWalkFn = orig })
	return &calls
}

// A recovery that stops before the junction pass still says how many
// recorded junctions it never recreated.
func TestRunRecoveryContext_StoppedBeforeJunctionPassReportsThem(t *testing.T) {
	withRecoverHost(t, "windows")
	calls := stubJunctionInstall(t, nil)
	provider := privateTestLocalProvider(t, t.TempDir())
	buildJunctionManifestFixture(t, provider, "snap-junctions-cancel", profileJunctions())
	ctx, cancel := context.WithCancel(context.Background())
	// Cancel as soon as the file phase downloads, so the run stops before 3b.
	cp := &cancelOnDownload{LocalProvider: provider, cancel: cancel}

	res, _ := RunRecoveryContext(ctx, RecoveryConfig{SnapshotID: "snap-junctions-cancel"}, cp)
	if len(*calls) != 0 {
		t.Fatalf("junctions created after cancellation: %v", *calls)
	}
	got := strings.Join(junctionWarnings(res.Warnings), "\n")
	if !strings.Contains(got, "2 junction(s)") || !strings.Contains(got, "not recreated") {
		t.Fatalf("warnings = %q, want the 2 junctions reported as not recreated", res.Warnings)
	}
}

type cancelOnDownload struct {
	*providers.LocalProvider
	cancel func()
}

func (p *cancelOnDownload) Download(remote, local string) error {
	err := p.LocalProvider.Download(remote, local)
	if strings.Contains(remote, "/files/") {
		p.cancel()
	}
	return err
}
