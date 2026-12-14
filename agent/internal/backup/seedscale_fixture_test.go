package backup

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const (
	seedScaleRoot      = "path_0"
	seedScaleGroupSize = 500
)

// Use the walker's root label as the relative source root too, so the host's
// temporary directory length affects neither path in a manifest entry.
func seedScaleFile(i int) (string, int64) {
	group := i / seedScaleGroupSize
	dir := fmt.Sprintf("%s/g%05d/", seedScaleRoot, group) + strings.Repeat("sub/", 10-group%11)
	length := 107
	// Per hundred paths, 2×260 + 6×106 + 92×107 = 11,000 characters.
	switch i % 100 {
	case 0, 1:
		length = 260
	case 2, 3, 4, 5, 6, 7:
		length = 106
	}
	// Both replacements are one character, including on decomposing filesystems.
	letter := "a"
	if i%50 == 9 {
		letter = "界"
	}
	name := fmt.Sprintf("%s%08d", dir, i)
	name += letter + strings.Repeat("x", length-len(name)-1)
	// Sizes in bytes after scaling by 1,000. Permute the buckets so
	// long paths aren't confined to one size class.
	var size int
	switch bucket := (i*37 + i/100) % 100; {
	case bucket < 70:
		size = 1 + i%65
	case bucket < 95:
		size = 66 + (i*7919)%16712
	default:
		size = 16778 + (i*7919)%49152
	}
	return name, int64(size)
}

// Stream a prior version of each base file to disk. A size change forces
// uploads and journal records even for a selection entirely in the base.
func seedScaleFixture(t *testing.T, count, baseCount int) (*seedScaleProvider, *BaseAttestation) {
	t.Helper()
	p := &seedScaleProvider{basePath: "base.json"}
	f, err := os.Create(p.basePath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	w := bufio.NewWriter(f)
	fmt.Fprintf(w, `{"id":%q,"backupIdentity":%q,"files":[`, seedScaleBase, seedScaleIdentity)
	enc := json.NewEncoder(w)
	var total int64
	var zeros [16778 + 49152]byte
	for i := 0; i < count; i++ {
		name, size := seedScaleFile(i)
		local := filepath.FromSlash(name)
		if i%seedScaleGroupSize == 0 {
			if err := os.MkdirAll(filepath.Dir(local), 0755); err != nil {
				t.Fatal(err)
			}
		}
		file, err := os.Create(local)
		if err != nil {
			t.Fatal(err)
		}
		if err := errors.Join(seedScaleSparse(file, size), file.Close()); err != nil {
			t.Fatal(err)
		}
		if i < baseCount {
			if i > 0 {
				w.WriteByte(',')
			}
			total += size + 1
			entry := SnapshotFile{
				SourcePath: local,
				BackupPath: ensureGzipExtension(path.Join(snapshotRootDir, seedScaleBase, snapshotFilesDir, name)),
				Size:       size + 1,
				ModTime:    time.Unix(1700000000, 0).UTC(),
				Checksum:   digestBytes(zeros[:size+1]).SHA256,
				Mode:       0644,
			}
			if err := enc.Encode(entry); err != nil {
				t.Fatal(err)
			}
		}
	}
	fmt.Fprintf(w, `],"size":%d}`, total)
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
	d, err := digestLocalFile(p.basePath)
	if err != nil {
		t.Fatal(err)
	}
	return p, &BaseAttestation{ManifestKey: seedScaleBaseKey, ManifestSHA256: d.SHA256, ManifestSize: d.Size}
}

const (
	seedScaleBase     = "snapshot-00000000-0000-4000-8000-000000000001"
	seedScaleBaseKey  = snapshotRootDir + "/" + seedScaleBase + "/" + snapshotManifestKey
	seedScaleIdentity = "seed-scale"
)

// Only the input fixture lives on disk. Never retain upload bodies or keys.
type seedScaleProvider struct {
	basePath      string
	manifestBytes atomic.Int64
}

func (p *seedScaleProvider) UploadWithDigest(ctx context.Context, local, remote string) (providers.UploadDigest, error) {
	if err := ctx.Err(); err != nil {
		return providers.UploadDigest{}, err
	}
	d, err := digestLocalFile(local)
	if err == nil && isManifestPath(remote) {
		p.manifestBytes.Store(d.Size)
	}
	return d, err
}

func (p *seedScaleProvider) Upload(local, remote string) error {
	_, err := p.UploadWithDigest(context.Background(), local, remote)
	return err
}

func (p *seedScaleProvider) Download(remote, local string) error {
	if remote != seedScaleBaseKey {
		return providers.ErrObjectNotFound
	}
	in, err := os.Open(p.basePath)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(local)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Close())
}

func (*seedScaleProvider) List(string) ([]string, error) { return nil, nil }

func (*seedScaleProvider) Delete(string) error { return nil }
