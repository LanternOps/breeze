package backup

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// ratioStore discards the parts and keeps only their sizes.
type ratioStore struct {
	vectorStore
	sizes map[string]int64
}

func (s *ratioStore) UploadWithDigest(_ context.Context, local, key string) (providers.UploadDigest, error) {
	d, err := digestLocalFile(local)
	s.sizes[key] = d.Size
	return d, err
}

// TestManifestSegmentRatio measures how well a manifest of real file names
// compresses, in the two shapes an entry has: one source path, or the shadow
// path and the live path of a Windows backup. The names come from
// BREEZE_BACKUP_ACCEPTANCE_TREE (the Go installation by default). Repeating
// that tree does not flatter gzip, which looks back 32 KiB only.
func TestManifestSegmentRatio(t *testing.T) {
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE") != "1" {
		t.Skip("large backup fixture")
	}
	entries := 500_000
	if raw := os.Getenv("BREEZE_BACKUP_ACCEPTANCE_FILES"); raw != "" {
		var err error
		if entries, err = strconv.Atoi(raw); err != nil || entries < 1 {
			t.Fatal("invalid file count", raw)
		}
	}
	tree := os.Getenv("BREEZE_BACKUP_ACCEPTANCE_TREE")
	if tree == "" {
		out, err := exec.CommandContext(t.Context(), "go", "env", "GOROOT").Output()
		if err != nil {
			t.Fatal(err)
		}
		tree = strings.TrimSpace(string(out))
	}
	var names []string
	err := filepath.WalkDir(tree, func(name string, e fs.DirEntry, err error) error {
		if err != nil || e.IsDir() || len(names) >= entries {
			return nil // unreadable folders are not part of this measurement
		}
		rel, err := filepath.Rel(tree, name)
		names = append(names, filepath.ToSlash(rel))
		return err
	})
	if err != nil || len(names) == 0 {
		t.Fatal(len(names), err)
	}
	for _, shadow := range []bool{false, true} {
		rng := rand.New(rand.NewPCG(1, 2))
		name := filepath.Join(t.TempDir(), "manifest")
		f, err := os.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		buffer, written := bufio.NewWriterSize(f, 1<<20), &digestWriter{hash: sha256.New()}
		id := brokeredIssuedID
		snapshot := &Snapshot{ID: id, Timestamp: time.Now().UTC(), BackupIdentity: "device"}
		sink, err := newManifestSink(teeWriter{buffer, written}, snapshot)
		if err != nil {
			t.Fatal(err)
		}
		for i := range entries {
			rel := "Users/person" + strconv.Itoa(i/len(names)) + "/" + names[i%len(names)]
			windows := strings.ReplaceAll(rel, "/", `\`)
			var sum [32]byte
			for k := range sum {
				sum[k] = byte(rng.Uint32())
			}
			e := SnapshotFile{SourcePath: `C:\` + windows, BackupPath: "snapshots/" + id + "/files/path_0/" + rel + ".gz", Size: rng.Int64N(1 << (8 + rng.IntN(20))),
				ModTime: time.Unix(1600000000+rng.Int64N(1<<27), rng.Int64N(1e7)*100).UTC(), Checksum: hex.EncodeToString(sum[:]), Mode: 0666, SDIndex: 1 + rng.IntN(40)}
			if shadow {
				e.OriginalPath, e.SourcePath = e.SourcePath, `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy12\`+windows
			}
			if err := sink.Append(e); err != nil {
				t.Fatal(err)
			}
		}
		if err := sink.Finish(snapshot); err != nil {
			t.Fatal(err)
		}
		if err := buffer.Flush(); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		reader, err := os.Open(name)
		if err != nil {
			t.Fatal(err)
		}
		store := &ratioStore{sizes: map[string]int64{}}
		start := time.Now()
		obj, err := segmentPublisher{provider: store}.publish(t.Context(), snapshot, reader, written.digest(), entries)
		took := time.Since(start)
		closeDecisionTest(t, reader)
		if err != nil {
			t.Fatal(err)
		}
		var stored int64
		for key, n := range store.sizes {
			if key != obj.Key {
				stored += n
			}
		}
		t.Logf("shadow paths=%t: %d entries (%d distinct names), %.0f bytes each, %d bytes in %d parts, %d stored (%.0f each), ratio %.2f, root %d bytes, %s (%.0f MB/s)",
			shadow, entries, len(names), float64(written.n)/float64(entries), written.n, len(store.sizes)-1, stored, float64(stored)/float64(entries), float64(written.n)/float64(stored), obj.Size, took.Round(time.Millisecond), float64(written.n)/1e6/took.Seconds())
	}
}

type teeWriter struct {
	a *bufio.Writer
	b *digestWriter
}

func (w teeWriter) Write(p []byte) (int, error) {
	if n, err := w.a.Write(p); err != nil {
		return n, err
	}
	return w.b.Write(p)
}
