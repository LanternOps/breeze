package bmr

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
		digest := integrity.DigestBytes(root)
		for _, e := range []*integrity.Expectation{nil, attestedExpectation(t, "s1", root)} {
			p := &scopedTestProvider{membership: true, nonScopedProvider: nonScopedProvider{files: files}}
			manifest, sum, _, err := downloadManifest(t.Context(), "s1", p, e)
			if err != nil || sum != digest || len(manifest.Files) != 2 || manifest.Files[1].BackupPath != external || !sameOriginalPath(manifest.Files[0].SourcePath, manifest.Files[1].SourcePath) {
				t.Fatalf("manifest %+v digest %s err %v", manifest, sum, err)
			}
			index := &FileIndexInfo{Status: "complete", ManifestSHA256: "wrong"}
			bs := &BootstrapResponse{Snapshot: &AuthenticatedSnapshot{SnapshotID: "s1", FileIndex: index}}
			if err := WidenScopeFromManifestVerified(t.Context(), p, bs, e); err == nil || p.Admits(external) {
				t.Fatal("scope widened for wrong digest")
			}
			index.ManifestSHA256 = digest
			if err := WidenScopeFromManifestVerified(t.Context(), p, bs, e); err != nil || !p.Admits(external) || len(p.admitted) != 1 {
				t.Fatalf("scope %v err %v", p.admitted, err)
			}
		}
		if segmented {
			delete(files, v.Parts[0].Key)
			p := &scopedTestProvider{membership: true, nonScopedProvider: nonScopedProvider{files: files}}
			bs := &BootstrapResponse{Snapshot: &AuthenticatedSnapshot{SnapshotID: "s1", FileIndex: &FileIndexInfo{Status: "complete", ManifestSHA256: digest}}}
			if err := WidenScopeFromManifestVerified(t.Context(), p, bs, attestedExpectation(t, "s1", root)); err == nil || !strings.Contains(err.Error(), "manifest_v4_invalid") || len(p.admitted) != 0 {
				t.Fatalf("bad segment widened scope %v err %v", p.admitted, err)
			}
		}
		return
	}
	t.Fatal("missing duplicate vector")
}

func TestRecoverySegmented(t *testing.T) { checkRecoveryDuplicate(t, true) }

func TestRecoveryManifestCapabilities(t *testing.T) {
	for _, capability := range []string{CapabilitySnapshotFileMembershipV1, "snapshot-manifest-segments-v1"} {
		if !HasCapability(ClientCapabilities(), capability) {
			t.Errorf("missing %s", capability)
		}
	}
}
func TestInvalidRootCode(t *testing.T) {
	p := &nonScopedProvider{files: map[string][]byte{"snapshots/s1/manifest.json": []byte(`{"formatVersion":4}`)}}
	r, err := RunRecoveryContext(t.Context(), RecoveryConfig{SnapshotID: "s1"}, p)
	if err == nil || r.Code != "manifest_v4_invalid" {
		t.Fatalf("result %+v, %v", r, err)
	}
}
