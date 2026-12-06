package providers_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// backup.UploadSourceInPlace against the S3 provider and the fake endpoint of
// digest_test.go (exported by export_test.go). It lives here, as an external
// test of this package, because that endpoint is test code of this package.
func TestUploadSourceInPlace_DigestIsOfTheStoredBytes_S3(t *testing.T) {
	cases := []struct {
		name      string
		size      int
		threshold int64 // 0 = the default (single PutObject for this size)
		wantMode  string
	}{
		{name: "single request", size: 300 * 1024},
		{name: "multipart", size: 12 << 20, threshold: 1 << 20, wantMode: "sequential"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.threshold > 0 {
				defer providers.SetS3MultipartThresholdForTest(tc.threshold)()
			}
			var modes []string
			defer providers.SetLargeDigestUploadHookForTest(func(mode string) { modes = append(modes, mode) })()

			store, url := providers.NewFakeS3ForTest(t)
			p := providers.NewS3ProviderWithEndpoint("bucket", "us-east-1", url, "key", "secret", "")
			original := bytes.Repeat([]byte("0123456789abcdef"), tc.size/16)
			src := filepath.Join(t.TempDir(), "disk.avhdx")
			if err := os.WriteFile(src, original, 0o644); err != nil {
				t.Fatal(err)
			}
			base, err := backup.StatBaseline(src)
			if err != nil {
				t.Fatalf("StatBaseline: %v", err)
			}

			// On the first read the upload reports, rewrite the source in
			// place with different bytes of the same length and put its
			// modification time back.
			var once sync.Once
			ctx := providers.WithUploadProgress(context.Background(), func(int64) {
				once.Do(func() {
					f, err := os.OpenFile(src, os.O_WRONLY, 0)
					if err != nil {
						t.Error(err)
						return
					}
					if _, err := f.WriteAt(bytes.Repeat([]byte{'Z'}, len(original)), 0); err != nil {
						t.Error(err)
					}
					if err := f.Close(); err != nil {
						t.Error(err)
					}
					if err := os.Chtimes(src, base.ModTime, base.ModTime); err != nil {
						t.Error(err)
					}
				})
			})

			const key = "snapshots/s/disks/disk.avhdx"
			d, err := backup.UploadSourceInPlace(ctx, p, src, key, base)
			if tc.wantMode != "" && (len(modes) != 1 || modes[0] != tc.wantMode) {
				t.Fatalf("upload mode = %v, want [%s]", modes, tc.wantMode)
			}
			if err != nil {
				// Failing the upload is an accepted outcome.
				t.Logf("upload failed: %v", err)
				return
			}
			stored := store.Only(t)
			if bytes.Equal(stored, original) {
				t.Fatal("control: the rewrite did not land during the upload, so this test proves nothing")
			}
			sum := sha256.Sum256(stored)
			if d.SHA256 != hex.EncodeToString(sum[:]) || d.Size != int64(len(stored)) {
				t.Fatalf("digest %s/%d does not describe the stored object %x/%d", d.SHA256, d.Size, sum, len(stored))
			}
			dst := filepath.Join(t.TempDir(), "stored")
			if err := p.Download(key, dst); err != nil {
				t.Fatalf("download: %v", err)
			}
			got, err := os.ReadFile(dst)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, stored) {
				t.Fatal("Download does not return the stored object")
			}
		})
	}
}
