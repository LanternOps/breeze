package rebuild

import (
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// The engine already owns TestMain. Reserve a per-process path for all
// preflights without creating anything for single-object reads. The v4
// fixture below supplies a real, automatically cleaned temporary directory.
func init() {
	home := filepath.Join(os.TempDir(), "rebuild-manifest-"+rand.Text())
	for _, key := range []string{"HOME", "USERPROFILE"} {
		if err := os.Setenv(key, home); err != nil {
			panic(err)
		}
	}
	providers.ManifestDataDir = func() string { return os.Getenv("HOME") }
}

func TestRecoverySingleGolden(t *testing.T) { checkRecoveryDuplicate(t, false) }

func checkRecoveryDuplicate(t *testing.T, segmented bool) {
	t.Helper()
	data, err := os.ReadFile("../testdata/manifest-v4-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors []struct {
		Name                      string
		LogicalBase64, RootBase64 []byte
		Parts                     []struct {
			Key          string
			StoredBase64 []byte
		}
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	for _, v := range vectors {
		if v.Name != "duplicate" {
			continue
		}
		root := v.LogicalBase64
		files := map[string][]byte{}
		if segmented {
			root = v.RootBase64
			for _, part := range v.Parts {
				files[part.Key] = part.StoredBase64
			}
		}
		files["snapshots/s1/manifest.json"] = root
		const external = "snapshots/s0/files/b.gz"
		p := &memProvider{files: files}
		for _, e := range []*integrity.Expectation{nil, attestedFor(t, p, "s1", []string{integrity.RoleManifest}, nil)} {
			snap, err := fetchManifest(t.Context(), p, "s1", e)
			if err != nil || snap.ID != "s1" || len(snap.Files) != 2 || snap.Files[0].SourcePath != snap.Files[1].SourcePath || snap.Files[1].BackupPath != external {
				t.Fatalf("snapshot %+v err %v", snap, err)
			}
		}
		if segmented {
			blocked := &memProvider{files: files, failKey: map[string]error{v.Parts[0].Key: providers.CheckManifestSpace(t.TempDir(), 1<<62)}}
			if _, err := fetchManifest(t.Context(), blocked, "s1", nil); err == nil || !strings.HasPrefix(err.Error(), "disk_full: ") {
				t.Errorf("lost disk token: %v", err)
			}
			delete(files, v.Parts[0].Key)
			if snap, err := fetchManifest(t.Context(), p, "s1", nil); err == nil || !strings.Contains(err.Error(), "manifest_v4_invalid") || snap != nil {
				t.Fatalf("bad segment accepted %+v err %v", snap, err)
			}
		}
		return
	}
	t.Fatal("missing duplicate vector")
}

func TestRecoverySegmented(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	checkRecoveryDuplicate(t, true)
}

func TestRecoveryManifestEnvironment(t *testing.T) {
	home, err := providers.ManifestHomeDir()
	if err != nil || home != providers.ManifestDataDir() || home != os.Getenv("HOME") || home != os.Getenv("USERPROFILE") || filepath.Dir(home) != filepath.Clean(os.TempDir()) {
		t.Fatalf("manifest home %q and data %q not isolated: %v", home, providers.ManifestDataDir(), err)
	}
}

func TestRecoveryRootDiskFull(t *testing.T) {
	full := providers.CheckManifestSpace(t.TempDir(), 1<<62)
	p := &memProvider{failKey: map[string]error{"snapshots/s1/manifest.json": full}}
	if _, err := fetchManifest(t.Context(), p, "s1", nil); err == nil || !strings.HasPrefix(err.Error(), "disk_full: ") {
		t.Errorf("lost disk token: %v", err)
	}
}
