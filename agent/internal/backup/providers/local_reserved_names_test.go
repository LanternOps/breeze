package providers

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"
)

// Windows takes such a source for a device or for the file x.
func TestLocalStoreReservedSourceNames(t *testing.T) {
	root, store := t.TempDir(), privateStoreTempDir(t)
	p := NewLocalProvider(store)
	for _, name := range []string{"nul", "aux.txt", "x", "x."} {
		src := filepath.Join(root, name)
		literal := literalpath.For(src)
		if err := os.WriteFile(literal, []byte("content of "+name), 0600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(literal) })
		if err := p.Upload(src, "object"); err != nil {
			t.Fatal(err)
		}
		if data, err := os.ReadFile(filepath.Join(store, "object")); err != nil || string(data) != "content of "+name {
			t.Errorf("%q stored as %q %v", name, data, err)
		}
	}
}
