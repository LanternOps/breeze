package storagesession

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"
)

// The writer opens the source itself, whole, in parts and to compare it with
// an object that is there already.
func TestReservedNamesUploaded(t *testing.T) {
	for _, size := range []int{100, 10 << 10} {
		b := newFakeWriteBackend(t)
		b.set(func(b *fakeWriteBackend) { b.conditional = true })
		p := newTestWriteProvider(t, b, Options{})
		p.singlePutMax, p.partSize, p.minPartSize = 4<<10, 3<<10, 1<<10
		root := t.TempDir()
		for i, name := range []string{"nul", "aux.txt", "x", "x.", "x "} {
			src := filepath.Join(root, name)
			literal := literalpath.For(src)
			data := bytes.Repeat([]byte{byte('a' + i)}, size)
			if err := os.WriteFile(literal, data, 0600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(literal) })
			key := objKey(fmt.Sprintf("files/%d", i))
			for range 2 { // the second time the object is there
				d, err := p.UploadWithDigest(t.Context(), src, key)
				if err != nil || d.Size != int64(size) || d.SHA256 != digestHex(data) {
					t.Fatalf("%q: %+v %v", name, d, err)
				}
				if size > 4<<10 {
					break
				}
			}
			if stored, ok := b.object(key); !ok || !bytes.Equal(stored, data) {
				t.Errorf("%q stored as %.8q", name, stored)
			}
		}
	}
}
