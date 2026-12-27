package backup

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// A server that does not ask for a part gets the ordinary backup it always
// got, whatever the helper is able to do. The rules of a closing part (keep
// what an emptied folder held, warn, end as partial) must not reach it.
func TestOrdinaryBackupWithoutPartsRequest(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	results := map[string][]string{}
	for _, mode := range []string{"ordinary without config", "ordinary"} {
		s := newSeriesServer(t, 3)
		emptied := t.TempDir()
		s.extraRoots = []string{emptied}
		gone := settledFile(t, emptied, "gone", "previous")
		autoTrial(t, s)
		if err := os.Remove(gone); err != nil {
			t.Fatal(err)
		}
		settledFile(t, s.root, "new", "content")
		s.stage = privateStreamStage(t, t.TempDir())
		j, err := s.run(t, 100, mode)
		snap := autoManifest(t, s, j, err)
		if j.Status != jobStatusCompleted || j.Warning != "" || j.ErrorCount != 0 || j.SeedResult != nil || j.SeedDecline != nil {
			t.Errorf("%s: status %s, errors %d, warning %q, seed %+v", mode, j.Status, j.ErrorCount, j.Warning, j.SeedResult)
		}
		if snap.CoverageKind != "" || snap.Coverage != nil || snap.SeedExcludeFingerprint != "" {
			t.Errorf("%s: coverage %q %+v", mode, snap.CoverageKind, snap.Coverage)
		}
		for _, f := range snap.Files {
			if f.SeedRoot != "" || f.CapturedLive {
				t.Errorf("%s: entry %+v", mode, f)
			}
			results[mode] = append(results[mode], strings.TrimPrefix(f.SourcePath, s.root))
		}
		if len(results[mode]) != 4 {
			t.Errorf("%s: %v", mode, results[mode])
		}
		if s.probes != 0 {
			t.Errorf("%s: destination probed", mode)
		}
		if _, err := os.Lstat(filepath.Join(s.stage, "seed")); !os.IsNotExist(err) {
			t.Errorf("%s: seed state left behind: %v", mode, err)
		}
	}
	if !reflect.DeepEqual(results["ordinary"], results["ordinary without config"]) {
		t.Errorf("different manifests: %v", results)
	}
}
