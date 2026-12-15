package manifestsource

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// vectorStore serves one root and one stored part, writing by path like
// every real provider does.
type vectorStore struct {
	providers.BackupProvider
	root, part []byte
	rootErr    error
	partErr    error
}

func (s *vectorStore) Download(key, dst string) error {
	if strings.HasSuffix(key, "/manifest.json") {
		if s.rootErr != nil {
			return s.rootErr
		}
		return os.WriteFile(dst, s.root, 0600)
	}
	if s.partErr != nil {
		return s.partErr
	}
	return os.WriteFile(dst, s.part, 0600)
}

type oneVector struct{ root, part, logical []byte }

func loadOneVector(t *testing.T) oneVector {
	t.Helper()
	b, err := os.ReadFile("../testdata/manifest-v4-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var all []struct {
		Name          string
		LogicalBase64 []byte
		RootBase64    []byte
		Parts         []struct{ StoredBase64 []byte }
	}
	if err := json.Unmarshal(b, &all); err != nil {
		t.Fatal(err)
	}
	for _, v := range all {
		if v.Name == "one" && len(v.Parts) == 1 {
			return oneVector{v.RootBase64, v.Parts[0].StoredBase64, v.LogicalBase64}
		}
	}
	t.Fatal("no one-part vector")
	return oneVector{}
}

// privateRoot opens a private directory as the caller's verified root.
func privateRoot(t *testing.T) (string, *os.Root) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "run")
	if err := securefs.EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })
	return dir, root
}

func dirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func assertEmpty(t *testing.T, dir string) {
	t.Helper()
	if names := dirNames(t, dir); len(names) != 0 {
		t.Fatalf("%s still holds %v", dir, names)
	}
}

func TestRootStagingReads(t *testing.T) {
	v := loadOneVector(t)
	dir, root := privateRoot(t)
	const doc = `{"files":[]}`
	src, err := OpenManifest(&vectorStore{root: []byte(doc)}, "s1", Options{Root: root, RootDir: dir, StagingDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	if names := dirNames(t, dir); len(names) != 1 || !strings.HasPrefix(names[0], "object-") {
		t.Fatalf("staged root: %v", names)
	}
	got, err := io.ReadAll(src)
	if err != nil || string(got) != doc || src.Format != "single" {
		t.Fatalf("single: %q %v", got, err)
	}
	if err := src.CloseChecked(); err != nil {
		t.Fatal(err)
	}
	assertEmpty(t, dir)

	src, err = OpenManifest(&vectorStore{root: v.root, part: v.part}, "s1", Options{Root: root, RootDir: dir, StagingDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	f, err := src.File()
	if err != nil {
		t.Fatal(err)
	}
	got, err = io.ReadAll(f)
	if err != nil || string(got) != string(v.logical) || src.Format != "v4" {
		t.Fatalf("v4: %q %v", got, err)
	}
	if err := src.CloseChecked(); err != nil {
		t.Fatal(err)
	}
	assertEmpty(t, dir)
}

// The caller's directory is renamed and a symlink to another account's
// directory planted at its old name after the root was opened. Nothing may
// be written to or removed from the victim, and the reads still succeed.
func TestRootStagingIgnoresSwappedName(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks need privileges on Windows")
	}
	v := loadOneVector(t)
	dir, root := privateRoot(t)
	victim := filepath.Join(t.TempDir(), "victim")
	if err := os.Mkdir(victim, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(victim, "keep.txt"), []byte("victim"), 0o600); err != nil {
		t.Fatal(err)
	}
	moved := dir + ".moved"
	if err := os.Rename(dir, moved); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, dir); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		store *vectorStore
		want  []byte
	}{
		{"single", &vectorStore{root: []byte(`{"files":[]}`)}, []byte(`{"files":[]}`)},
		{"v4", &vectorStore{root: v.root, part: v.part}, v.logical},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src, err := OpenManifest(tc.store, "s1", Options{Root: root, RootDir: dir, StagingDir: dir})
			if err == nil {
				var f *os.File
				if f, err = src.File(); err == nil {
					var got []byte
					got, err = io.ReadAll(f)
					if err == nil && string(got) != string(tc.want) {
						err = errors.New("wrong manifest bytes")
					}
				}
				err = errors.Join(err, src.CloseChecked())
			}
			if names := dirNames(t, victim); !slices.Equal(names, []string{"keep.txt"}) {
				t.Fatalf("victim holds %v", names)
			}
			if err != nil {
				t.Fatal(err)
			}
			assertEmpty(t, moved)
		})
	}
}

func TestRootStagingCleanupOnFailure(t *testing.T) {
	v := loadOneVector(t)
	badPart := slices.Clone(v.part)
	badPart[len(badPart)-1] ^= 0xff
	for _, tc := range []struct {
		name   string
		store  *vectorStore
		opts   Options
		atOpen bool
	}{
		{name: "root download error", store: &vectorStore{rootErr: errors.New("refused")}, atOpen: true},
		{name: "root digest mismatch", store: &vectorStore{root: []byte(`{"files":[]}`)}, opts: Options{Expected: &providers.UploadDigest{Size: 1, SHA256: "00"}}, atOpen: true},
		{name: "root over limit", store: &vectorStore{root: []byte(`{"files":[]}`)}, opts: Options{Limits: Limits{SingleBytes: 2}}, atOpen: true},
		{name: "part download error", store: &vectorStore{root: v.root, partErr: errors.New("refused")}},
		{name: "part digest mismatch", store: &vectorStore{root: v.root, part: badPart}},
		{name: "part over limit", store: &vectorStore{root: v.root, part: append(slices.Clone(v.part), 0)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir, root := privateRoot(t)
			opts := tc.opts
			opts.Root, opts.RootDir, opts.StagingDir = root, dir, dir
			src, err := OpenManifest(tc.store, "s1", opts)
			if tc.atOpen {
				if err == nil {
					src.Close()
					t.Fatal("open succeeded")
				}
				assertEmpty(t, dir)
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := src.File(); err == nil {
				t.Fatal("assembly succeeded")
			}
			if err := src.CloseChecked(); err != nil {
				t.Fatal(err)
			}
			assertEmpty(t, dir)
		})
	}
}

func TestRootRefusesPathOptions(t *testing.T) {
	dir, root := privateRoot(t)
	store := &vectorStore{root: []byte(`{"files":[]}`)}
	for _, opts := range []Options{
		{Root: root, RootDir: dir, KeepParts: true},
		{Root: root, RootDir: dir, FetchRoot: func(string, string) (string, string, error) { return "", "", errors.New("unused") }},
	} {
		if src, err := OpenManifest(store, "s1", opts); err == nil {
			src.Close()
			t.Fatal("accepted a path-only option with Root")
		}
	}
	assertEmpty(t, dir)
}
