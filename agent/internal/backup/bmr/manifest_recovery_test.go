package bmr

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// All recovery entry points, including older tests without explicit staging,
// must resolve manifest state inside this test binary's temporary home.
func TestMain(m *testing.M) {
	home, err := os.MkdirTemp("", "bmr-manifest-home-*")
	if err != nil {
		panic(err)
	}
	for _, key := range []string{"HOME", "USERPROFILE"} {
		if err := os.Setenv(key, home); err != nil {
			panic(err)
		}
	}
	providers.ManifestDataDir = func() string { return home }
	code := m.Run()
	_ = os.RemoveAll(home)
	os.Exit(code)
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
			full := providers.CheckManifestSpace(t.TempDir(), 1<<62)
			if full == nil || !strings.HasPrefix(full.Error(), "disk_full: ") {
				t.Fatalf("expected disk-full error, got %v", full)
			}
			for _, cause := range []error{errors.New("broker refused"), full} {
				probe := &recoveryRootProbe{nonScopedProvider: nonScopedProvider{files: files}, partErr: cause}
				result, err := RunRecoveryContext(t.Context(), RecoveryConfig{SnapshotID: "s1"}, probe)
				if !errors.Is(err, cause) || result.Code != "" || !strings.Contains(result.Error, cause.Error()) {
					t.Errorf("transport failure %v: result %+v, err %v", cause, result, err)
				}
				if strings.HasPrefix(cause.Error(), "disk_full: ") && (err == nil || !strings.HasPrefix(err.Error(), "disk_full: ") || !strings.HasPrefix(result.Error, "disk_full: ")) {
					t.Errorf("lost disk token: %+v, err %v", result, err)
				}
			}
			delete(files, v.Parts[0].Key)
			p := &missingPartProvider{&scopedTestProvider{membership: true, nonScopedProvider: nonScopedProvider{files: files}}}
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

// Only confirmed remote absence is a missing segment. A bare local
// os.ErrNotExist can also mean the download destination disappeared.
type missingPartProvider struct{ *scopedTestProvider }

func (p *missingPartProvider) Download(key, dst string) error {
	if _, ok := p.files[key]; !ok {
		return providers.ErrObjectNotFound
	}
	return p.scopedTestProvider.Download(key, dst)
}

type recoveryRootProbe struct {
	nonScopedProvider
	dst     string
	rootErr error
	partErr error
	remove  bool
}

func (p *recoveryRootProbe) Download(key, dst string) error {
	p.dst = dst
	if p.rootErr != nil {
		return p.rootErr
	}
	if p.remove {
		return os.Remove(dst)
	}
	return p.nonScopedProvider.Download(key, dst)
}

func (p *recoveryRootProbe) DownloadLimited(_ context.Context, key, dst string, _ int64) error {
	if strings.Contains(key, "/manifest-parts/") {
		return p.partErr
	}
	// Simulate a four-byte limit on the bounded path.
	if p.partErr == nil && len(p.files[key]) > 4 {
		return providers.ErrDownloadLimit
	}
	return p.Download(key, dst)
}

func TestRecoverySingleDownload(t *testing.T) {
	for _, root := range [][]byte{[]byte("{}"), []byte("{\"files\":[]}\n")} {
		for _, e := range []*integrity.Expectation{nil, attestedExpectation(t, "s1", root)} {
			p := &recoveryRootProbe{nonScopedProvider: nonScopedProvider{files: map[string][]byte{"snapshots/s1/manifest.json": root}}}
			src, _, err := OpenRecoveryManifest(t.Context(), p, "s1", e)
			if err != nil {
				t.Errorf("attested=%v: %v", e.Attested(), err)
				continue
			}
			got, err := io.ReadAll(src)
			rootDigest, digestErr := src.RootDigest()
			src.Close()
			if digestErr != nil {
				t.Fatal(digestErr)
			}
			if err != nil || !bytes.Equal(got, root) || rootDigest.SHA256 != integrity.DigestBytes(root) || filepath.Dir(p.dst) != filepath.Clean(os.TempDir()) || p.dst != src.RootPath {
				t.Errorf("attested=%v: %q digest=%s downloaded to %q opened %q err=%v", e.Attested(), got, src.Root.SHA256, p.dst, src.RootPath, err)
			}
		}
	}
}

func TestRecoveryScopeErrors(t *testing.T) {
	bs := &BootstrapResponse{Snapshot: &AuthenticatedSnapshot{SnapshotID: "s1"}}
	missing := &recoveryRootProbe{remove: true}
	err := WidenScopeFromManifestVerified(t.Context(), missing, bs, nil)
	if err == nil || !strings.HasPrefix(err.Error(), "bmr: read manifest for scope check: ") || !errors.Is(err, os.ErrNotExist) {
		t.Errorf("missing downloaded file: %v", err)
	}
	for _, tc := range []struct {
		data []byte
		want string
	}{
		{nil, "bmr: download manifest for scope check: " + os.ErrNotExist.Error()},
		{[]byte("{"), "bmr: decode manifest for scope check: unexpected end of JSON input"},
	} {
		p := &nonScopedProvider{}
		if tc.data != nil {
			p.files = map[string][]byte{"snapshots/s1/manifest.json": tc.data}
		}
		if err := WidenScopeFromManifestVerified(t.Context(), p, bs, nil); err == nil || err.Error() != tc.want {
			t.Errorf("got %v, want %q", err, tc.want)
		}
	}
}

func TestRecoveryManifestEnvironment(t *testing.T) {
	home, err := providers.ManifestHomeDir()
	if err != nil || home != providers.ManifestDataDir() || home != os.Getenv("HOME") || home != os.Getenv("USERPROFILE") || filepath.Dir(home) != filepath.Clean(os.TempDir()) {
		t.Fatalf("manifest home %q and data %q not isolated: %v", home, providers.ManifestDataDir(), err)
	}
}

func TestRecoveryRootDiskFull(t *testing.T) {
	_, _, _, err := downloadManifest(t.Context(), "s1", &recoveryRootProbe{rootErr: syscall.ENOSPC}, nil)
	if err == nil || err.Error() != "bmr: download manifest: "+syscall.ENOSPC.Error() {
		t.Errorf("root download: %v", err)
	}
}
