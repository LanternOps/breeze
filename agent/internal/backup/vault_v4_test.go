package backup

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type vaultVectorStore struct {
	vectorStore
	hidden, interrupt             string
	deleted, uploaded, downloaded []string
}

func (s *vaultVectorStore) List(prefix string) ([]string, error) {
	keys, err := s.vectorStore.List(prefix)
	return slices.DeleteFunc(keys, func(key string) bool { return key == s.hidden }), err
}

func (s *vaultVectorStore) Delete(key string) error {
	s.deleted = append(s.deleted, key)
	if key == s.interrupt {
		return errors.New("interrupted")
	}
	return s.vectorStore.Delete(key)
}

func (s *vaultVectorStore) Upload(src, key string) error {
	s.uploaded = append(s.uploaded, key)
	return s.vectorStore.Upload(src, key)
}

func (s *vaultVectorStore) Download(key, dst string) error {
	s.downloaded = append(s.downloaded, key)
	return s.vectorStore.Download(key, dst)
}

const (
	vaultLocalKey    = "snapshots/s1/files/a.gz"
	vaultExternalKey = "snapshots/s0/files/b.gz"
)

func vaultVector(t *testing.T, segmented bool) (*vaultVectorStore, string) {
	t.Helper()
	v := committedVector(t, "duplicate")
	store := v.store()
	if !segmented {
		store = vectorStore{vectorKey: v.Logical}
	}
	store[vaultLocalKey] = []byte("a")
	store[vaultExternalKey] = []byte("b")
	return &vaultVectorStore{vectorStore: store}, v.Parts[0].Key
}

func TestVaultSingleRetentionGolden(t *testing.T) {
	store, _ := vaultVector(t, false)
	vm := VaultManager{vault: store}
	if err := vm.EnforceRetention(); err != nil {
		t.Fatal(err)
	}
	want := []string{vaultExternalKey, vaultLocalKey, vectorKey}
	if !slices.Equal(store.deleted, want) {
		t.Fatalf("deleted %v, want %v", store.deleted, want)
	}
}

func TestVaultV4Retention(t *testing.T) {
	for _, tc := range []string{"root", "segment", "success"} {
		t.Run(tc, func(t *testing.T) {
			store, part := vaultVector(t, true)
			if _, yes := vaultManifestDirID(part); yes {
				t.Fatal("segment is not a root")
			}
			vm := VaultManager{vault: store}
			want := []string{vaultExternalKey, vaultLocalKey, vectorKey}
			if tc == "root" {
				store.interrupt = vectorKey
			} else {
				want = append(want, part)
			}
			if tc == "segment" {
				store.interrupt = part
			}
			err := vm.EnforceRetention()
			if (err == nil) != (tc == "success") || !slices.Equal(store.deleted, want) {
				t.Fatalf("deleted %v want %v, err %v", store.deleted, want, err)
			}
			if (store.vectorStore[vectorKey] != nil) != (tc == "root") || (store.vectorStore[part] != nil) != (tc != "success") {
				t.Fatalf("remaining keys %v", store.vectorStore)
			}
		})
	}
}

func TestVaultV4Sync(t *testing.T) {
	for _, tc := range []string{"unlisted", "success"} {
		t.Run(tc, func(t *testing.T) {
			primary, part := vaultVector(t, true)
			if tc == "unlisted" {
				primary.hidden = part
			}
			vault := &vaultVectorStore{vectorStore: vectorStore{}}
			vm := VaultManager{vault: vault, primary: primary}
			result, err := vm.SyncSnapshot("s1")
			if tc == "unlisted" {
				if err == nil || len(vault.uploaded) != 0 {
					t.Fatalf("copied despite missing segment in listing: %v", err)
				}
				return
			}
			if err != nil || result.FileCount != 4 || len(vault.uploaded) != 4 || vault.uploaded[3] != vectorKey {
				t.Fatalf("copied %v: %v", vault.uploaded, err)
			}
			if !bytes.Equal(vault.vectorStore[vectorKey], primary.vectorStore[vectorKey]) || !bytes.Equal(vault.vectorStore[part], primary.vectorStore[part]) || len(primary.downloaded) != 4 {
				t.Fatalf("expected one verified copy of each object: %v", primary.downloaded)
			}
		})
	}
}

func TestVaultV4SyncCorruptExistingSegment(t *testing.T) {
	primary, part := vaultVector(t, true)
	vault := &vaultVectorStore{vectorStore: vectorStore{part: []byte("bad")}}
	vm := VaultManager{vault: vault, primary: primary}
	if _, err := vm.SyncSnapshot("s1"); err == nil || vault.vectorStore[vectorKey] != nil {
		t.Fatal("published a root over a corrupt segment")
	}
}

func TestVaultV4ReservedParts(t *testing.T) {
	t.Run("alias", func(t *testing.T) {
		primary, part := vaultVector(t, true)
		alias := strings.Replace(part, "manifest-parts", "MANIFEST-PARTS", 1)
		primary.vectorStore[alias] = []byte("alias")
		vault := &vaultVectorStore{vectorStore: vectorStore{}}
		vm := VaultManager{vault: vault, primary: primary}
		if _, err := vm.SyncSnapshot("s1"); err != nil || slices.Contains(primary.downloaded, alias) || vault.vectorStore[alias] != nil {
			t.Fatalf("alias copied: %v %v", primary.downloaded, err)
		}
	})
	t.Run("reference", func(t *testing.T) {
		const alias = "snapshots/s0/MANIFEST-PARTS/b.gz"
		doc := strings.Replace(string(committedVector(t, "duplicate").Logical), vaultExternalKey, alias, 1)
		primary := segmentVector(t, "alias", doc, 2, 0, nil).store()
		primary[alias] = []byte("alias")
		primary[vaultLocalKey] = []byte("a")
		vault := vectorStore{}
		vm := VaultManager{vault: vault, primary: primary}
		if _, err := vm.SyncSnapshot("s1"); err == nil || len(vault) != 0 {
			t.Fatalf("reserved reference copied: %v", err)
		}
	})
	t.Run("repair", func(t *testing.T) {
		primary, part := vaultVector(t, true)
		delete(primary.vectorStore, vaultExternalKey)
		vault := vectorStore{vectorKey: primary.vectorStore[vectorKey]}
		vm := VaultManager{vault: vault, primary: primary}
		if _, err := vm.SyncSnapshot("s1"); err == nil || vault[part] == nil {
			t.Fatalf("lost repaired segment on rollback: %v", err)
		}
	})
}

func TestVaultSegmentTransport(t *testing.T) {
	p := &manifestProbe{partErr: errors.New("offline")}
	v := VaultManager{vault: p}
	dst := filepath.Join(t.TempDir(), "part")
	if err := os.WriteFile(dst, []byte("a"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := v.checkVaultSegment("part", dst); !errors.Is(err, p.partErr) || strings.Contains(err.Error(), "manifest_v4_invalid") {
		t.Fatal(err)
	}
}
