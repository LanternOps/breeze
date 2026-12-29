package rebuild

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
)

// addFiles puts files at the end of a seeded snapshot. A nil content is an
// object that is not stored.
func addFiles(t *testing.T, p *memProvider, id string, files map[string][]byte, order ...string) {
	t.Helper()
	key := "snapshots/" + id + "/manifest.json"
	var snap backup.Snapshot
	if err := json.Unmarshal(p.files[key], &snap); err != nil {
		t.Fatal(err)
	}
	for i, path := range order {
		object := "snapshots/" + id + "/files/clash/" + string(rune('a'+i))
		b := files[path]
		if b != nil {
			p.files[object] = b
		}
		snap.Files = append(snap.Files, backup.SnapshotFile{SourcePath: path, BackupPath: object, Size: int64(len(b)), Checksum: sum(b), Mode: 0o644})
	}
	data, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	p.files[key] = data
}

// wantClashOnly runs a rebuild that fails once after the restore, and again: a
// file with the place of another one is left out with a warning, and the
// checks at the end pass over it, although the second run does not restore.
func wantClashOnly(t *testing.T, platform string, opts Options, first, second string) {
	t.Helper()
	phases := platformPhases[platform]
	t.Cleanup(func() { platformPhases[platform] = phases })
	for i := range 2 {
		platformPhases[platform] = slices.Clone(phases)
		if i == 0 {
			at := slices.IndexFunc(phases, func(p phaseFn) bool { return p.phase == PhaseIdentity })
			platformPhases[platform][at].fn = func(context.Context, *run) error { return errors.New("injected") }
		}
		res, err := Run(context.Background(), opts)
		if i == 0 && (err == nil || res.PhaseReached != PhaseIdentity) || i == 1 && (err != nil || res.Status != "completed") {
			t.Fatalf("run %d = %+v %v", i, res, err)
		}
		if res.FilesFailed != 1 || !slices.Equal(res.FailedFilesSample, []string{second}) || res.Resumed != (i == 1) {
			t.Fatalf("run %d: failed %d %q, resumed %v", i, res.FilesFailed, res.FailedFilesSample, res.Resumed)
		}
		warnings := strings.Join(res.Warnings, "\n")
		for _, want := range []string{"1 file(s) failed to restore (first 1 shown): " + second, "the rebuild goes on without these files"} {
			if !strings.Contains(warnings, want) {
				t.Errorf("run %d: warnings %q do not say %q", i, warnings, want)
			}
		}
		if i > 0 {
			continue
		}
		// A progress message has room for the first warnings only.
		one := strings.Index(warnings, "could not restore "+second+": "+first+" is already in its place")
		if one < 0 || one < strings.Index(warnings, "the rebuild goes on without these files") {
			t.Errorf("warnings %q do not name both files after the summary", warnings)
		}
	}
}

func windowsVolume(p string) string {
	if len(p) >= 2 && p[1] == ':' {
		return p[:2]
	}
	return ""
}

func TestRun_NamesThatClashDoNotStopALinuxRebuild(t *testing.T) {
	skipUnlessLinuxSystemState(t)
	t.Cleanup(backup.SetVolumeNameForTest(windowsVolume)) // two drives, one place
	for _, other := range []bool{false, true} {
		resetBmrCalls()
		dir := t.TempDir()
		p := seedSnapshot(t, "snap-1", testLayout())
		first, second := "C:/srv/xt_mark.h", "D:/srv/xt_mark.h"
		files, order := map[string][]byte{first: []byte("upper"), second: []byte("lower one")}, []string{first, second}
		if other {
			order = append(order, "/srv/lost")
		}
		addFiles(t, p, "snap-1", files, order...)
		opts := Options{SnapshotID: "snap-1", Provider: p, Target: Target{Kind: TargetDisk, Path: "/dev/sdb"}, Identity: IdentityNew, StateDir: dir, StagingRoot: filepath.Join(dir, "mnt"), System: newFakeSystem(dir, 100*GiB), SkipBoot: true}
		if !other {
			wantClashOnly(t, "linux", opts, first, second)
			continue
		}
		if res, err := Run(context.Background(), opts); err == nil || res.PhaseReached != PhaseRestore || res.FilesFailed != 2 {
			t.Fatalf("with another failure = %+v %v, want the restore phase to stop", res, err)
		}
	}
}

func TestRun_NamesThatClashDoNotStopAWindowsRebuild(t *testing.T) {
	probe := t.TempDir()
	if err := os.WriteFile(filepath.Join(probe, "probe"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(probe, "PROBE")); err != nil {
		t.Skip("this volume tells upper and lower case apart")
	}
	withHostPlatformWindows(t)
	for _, other := range []bool{false, true} {
		dir := t.TempDir()
		opts, _ := winFakeOptions(t, dir)
		first, second := "C:/Users/dev/xt_MARK.h", "C:/Users/dev/xt_mark.h"
		files, order := map[string][]byte{first: []byte("upper"), second: []byte("lower one")}, []string{first, second}
		if other {
			order = append(order, "C:/Users/dev/lost")
		}
		addFiles(t, opts.Provider.(*memProvider), "win-1", files, order...)
		if !other {
			wantClashOnly(t, "windows", opts, first, second)
			continue
		}
		if res, err := Run(context.Background(), opts); err == nil || res.PhaseReached != PhaseRestore || res.FilesFailed != 2 {
			t.Fatalf("with another failure = %+v %v, want the restore phase to stop", res, err)
		}
	}
}
