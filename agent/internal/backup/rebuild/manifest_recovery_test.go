package rebuild

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
)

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
			delete(files, v.Parts[0].Key)
			if snap, err := fetchManifest(t.Context(), p, "s1", nil); err == nil || !strings.Contains(err.Error(), "manifest_v4_invalid") || snap != nil {
				t.Fatalf("bad segment accepted %+v err %v", snap, err)
			}
		}
		return
	}
	t.Fatal("missing duplicate vector")
}

func TestRecoverySegmented(t *testing.T) { checkRecoveryDuplicate(t, true) }
