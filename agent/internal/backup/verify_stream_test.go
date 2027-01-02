package backup

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	mathrand "math/rand/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// filesOnly hides that a provider can stream, which leaves the check as it
// was: every object into a temporary file.
type filesOnly struct {
	providers.BackupProvider
	providers.ContextDownloader
}

type vaultFilesOnly struct {
	filesOnly
	providers.SourceSkipper
}

func hideStream(p providers.BackupProvider) providers.BackupProvider {
	f := filesOnly{p, p.(providers.ContextDownloader)}
	if s, ok := p.(providers.SourceSkipper); ok {
		return vaultFilesOnly{f, s}
	}
	return f
}

// rawStore is a set of objects exactly as they lie in storage.
type rawStore map[string][]byte

func (s rawStore) local(t *testing.T) providers.BackupProvider {
	t.Helper()
	dir := t.TempDir()
	p := privateTestLocalProvider(t, dir)
	src := filepath.Join(t.TempDir(), "object")
	if err := os.WriteFile(src, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for key, data := range s {
		if err := p.Upload(src, key); err != nil { // makes the folders
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, filepath.FromSlash(key)), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return p
}

// s3 serves the objects over HTTP; a key in cut loses its connection halfway.
func (s rawStore) s3(t *testing.T, cut map[string]bool) providers.BackupProvider {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.URL.Path, "/bucket/")
		data, ok := s[key]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `<Error><Code>NoSuchKey</Code></Error>`)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprint(len(data)))
		if cut[key] {
			_, _ = w.Write(data[:len(data)/2])
			panic(http.ErrAbortHandler)
		}
		_, _ = w.Write(data)
	}))
	t.Cleanup(srv.Close)
	return providers.NewS3ProviderWithEndpoint("bucket", "us-east-1", srv.URL, "key", "secret", "")
}

func gzipped(t *testing.T, data []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// The check must say about every object what it said when it wrote each one
// to a temporary file first.
func TestVerifyStreamsWithTheResultOfTheFileCheck(t *testing.T) {
	seed := uint64(time.Now().UnixNano())
	t.Logf("seed %d", seed)
	rng := mathrand.New(mathrand.NewPCG(seed, 1))
	const id = "parity"
	damage := map[string]func(stored, content []byte) []byte{
		"good":  func(stored, _ []byte) []byte { return stored },
		"cut":   func(stored, _ []byte) []byte { return stored[:rng.IntN(len(stored)+1)] },
		"byte":  func(stored, _ []byte) []byte { return flipOne(rng, stored) },
		"plain": func(_, content []byte) []byte { return content }, // not gzip where gzip is expected
		"extra": func(stored, _ []byte) []byte { return append(slices.Clone(stored), "trailing bytes"...) },
		"twice": func(stored, _ []byte) []byte { return append(slices.Clone(stored), stored...) },
		"empty": func(_, _ []byte) []byte { return nil },
		"gone":  nil,
	}
	kinds := slices.Sorted(maps.Keys(damage))

	// build stores the same snapshot twice, each copy with its own damage.
	build := func(compress bool) (snap Snapshot, vault, primary rawStore, cut map[string]bool) {
		snap = Snapshot{ID: id, Timestamp: time.Unix(1_700_000_000, 0).UTC()}
		vault, primary, cut = rawStore{}, rawStore{}, map[string]bool{}
		for i := range 160 {
			content := make([]byte, rng.IntN(3)*rng.IntN(100_000))
			_, _ = rand.Read(content)
			key := fmt.Sprintf("snapshots/%s/files/f%03d", id, i)
			stored := content
			if compress {
				key += ".gz"
				stored = gzipped(t, content)
			}
			f := SnapshotFile{SourcePath: "/data/" + path.Base(key), BackupPath: key, Size: int64(len(content)),
				Checksum: integrity.DigestBytes(content), Volatile: rng.IntN(4) == 0}
			if rng.IntN(4) == 0 {
				f.Checksum = ""
			}
			if rng.IntN(8) == 0 {
				f.Size += int64(rng.IntN(5)) - 2
			}
			// Chance alone sometimes makes no file that passes in attested mode
			// with gzip, or none whose failure sets the code integrity_mismatch.
			fixed := map[int]string{0: "plain"}
			if compress {
				fixed[1] = "extra"
			}
			if fixed[i] != "" {
				f.Size, f.Checksum, f.Volatile = int64(len(content)), integrity.DigestBytes(content), false
			}
			snap.Files = append(snap.Files, f)
			for _, copyOf := range []rawStore{vault, primary} {
				kind := "good"
				if rng.IntN(2) == 0 {
					kind = kinds[rng.IntN(len(kinds))]
				}
				if fixed[i] != "" {
					kind = fixed[i]
				}
				if d := damage[kind]; d != nil {
					copyOf[key] = d(stored, content)
				}
			}
			cut[key] = rng.IntN(20) == 0 && fixed[i] == ""
		}
		manifest, err := json.Marshal(snap)
		if err != nil {
			t.Fatal(err)
		}
		vault["snapshots/"+id+"/manifest.json"] = manifest
		primary["snapshots/"+id+"/manifest.json"] = manifest
		return snap, vault, primary, cut
	}

	seen := map[string]bool{}
	for _, compress := range []bool{false, true} {
		_, vault, primary, cut := build(compress)
		e := (&integritySnapshot{provider: primary.local(t).(*providers.LocalProvider), snapshotID: id}).attested(t)
		for store, p := range map[string]providers.BackupProvider{
			"local":            primary.local(t),
			"s3":               primary.s3(t, cut),
			"vault then local": providers.NewFallbackProvider(vault.local(t), primary.local(t)),
			"vault then s3":    providers.NewFallbackProvider(vault.local(t), primary.s3(t, cut)),
		} {
			for mode, e := range map[string]*integrity.Expectation{"plain": nil, "override": overrideExpectation(t, id), "attested": e} {
				t.Run(fmt.Sprintf("%s/%s/gzip=%v", store, mode, compress), func(t *testing.T) {
					if _, ok := providers.Streamer(p); !ok {
						t.Fatal("the provider does not stream")
					}
					if _, ok := providers.Streamer(hideStream(p)); ok {
						t.Fatal("the comparison streams as well")
					}
					var results []*VerifyResult
					for _, p := range []providers.BackupProvider{hideStream(p), p} {
						r, err := VerifyIntegrityWithOptions(t.Context(), p, id, VerifyOptions{Integrity: e})
						if err != nil {
							t.Fatal(err)
						}
						r.DurationMs = 0
						results = append(results, r)
					}
					if !reflect.DeepEqual(results[0], results[1]) {
						t.Errorf("file   %+v\nstream %+v", *results[0], *results[1])
					}
					if results[1].FilesVerified == 0 || results[1].FilesFailed == 0 {
						t.Errorf("nothing to compare: %+v", *results[1])
					}
					seen[results[1].Code] = true
				})
			}
		}
	}
	for _, code := range []string{"", "integrity_mismatch"} {
		if !seen[code] {
			t.Errorf("no run ended with code %q: %v", code, seen)
		}
	}
}

func flipOne(rng *mathrand.Rand, b []byte) []byte {
	b = slices.Clone(b)
	if len(b) > 0 {
		b[rng.IntN(len(b))] ^= 0x40
	}
	return b
}

func TestVerifyNeedsNoRoomForTheFiles(t *testing.T) {
	const id = "noroom"
	snap := Snapshot{ID: id}
	store := rawStore{}
	content := make([]byte, 20*mib)
	for i := range 4 {
		key := fmt.Sprintf("snapshots/%s/files/f%d.gz", id, i)
		store[key] = gzipped(t, content)
		snap.Files = append(snap.Files, SnapshotFile{SourcePath: fmt.Sprintf("/f%d", i), BackupPath: key,
			Size: int64(len(content)), Checksum: integrity.DigestBytes(content)})
	}
	manifest, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	store["snapshots/"+id+"/manifest.json"] = manifest
	p := store.local(t)
	vol := newFakeVolume(t, mib)
	r, err := VerifyIntegrityWithOptions(t.Context(), p, id, VerifyOptions{WorkRoot: vol.dir})
	if err != nil || r.Status != "passed" || r.FilesVerified != 4 || r.SizeBytes != 4*20*mib {
		t.Fatalf("%+v, %v", r, err)
	}
}

// 512 MiB through one check, in no more memory than a small object takes.
func TestVerifyStreamMemoryDoesNotGrowWithTheObject(t *testing.T) {
	const size = 512 * mib
	const key = "snapshots/big/files/big.gz"
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	zero := make([]byte, mib)
	for range size / mib {
		if _, err := w.Write(zero); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	p := rawStore{key: b.Bytes()}.local(t)
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	o := verifySnapshotFile(t.Context(), p, SnapshotFile{BackupPath: key, Size: size}, nil, "")
	runtime.ReadMemStats(&after)
	if o.state != fileVerified || o.size != size {
		t.Fatalf("%+v", o)
	}
	if got := after.TotalAlloc - before.TotalAlloc; got > 4*mib {
		t.Errorf("allocated %d bytes for an object of %d", got, size)
	}
}

// streamScript is scriptedDownloadProvider for objects that are streamed.
type streamScript struct{ *scriptedDownloadProvider }

func (p streamScript) StreamObject(ctx context.Context, key string, start func() io.Writer) error {
	dir, err := os.MkdirTemp("", "stream-script-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	if err := p.DownloadContext(ctx, key, filepath.Join(dir, "object")); err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(dir, "object"))
	if err == nil {
		_, err = start().Write(data)
	}
	return err
}

func TestStreamedCheckKeepsDeadlineBudgetAndSessionLoss(t *testing.T) {
	t.Run("stall fails only that file", func(t *testing.T) {
		defer setDownloadTimeoutFloorForTest(100 * time.Millisecond)()
		p := streamScript{newScriptedDownloadProvider(t, "s", 6, 2)}
		runWithWatchdog(t, 30*time.Second, func() {
			r, err := VerifyIntegrity(p, "s")
			if err != nil || r.Status != "partial" || r.FilesVerified != 5 || !slices.Equal(r.FailedFiles, []string{"snapshots/s/files/f002.txt"}) {
				t.Errorf("%+v, %v", r, err)
			}
		})
	})
	t.Run("time budget", func(t *testing.T) {
		budget := useManualBudgetForTest(t)
		p := streamScript{newScriptedDownloadProvider(t, "s", 4, 3)}
		p.onStall = budget.expire
		defer setVerifyConcurrencyForTest(1)()
		r, err := VerifyIntegrityWithOptions(t.Context(), p, "s", VerifyOptions{TimeBudget: time.Hour})
		if err != nil || r.Status != "partial" || r.FilesVerified != 3 || r.FilesFailed != 0 || r.FilesUnchecked != 1 || !strings.Contains(r.Error, "time budget") {
			t.Fatalf("%+v, %v", r, err)
		}
	})
	t.Run("session lost", func(t *testing.T) {
		p := streamScript{newScriptedDownloadProvider(t, "s", 50)}
		p.objectErr = sessionGoneFrom(10)
		r, err := VerifyIntegrity(p, "s")
		if err != nil || r.Code != ResultCodeStorageSessionLost || r.FilesFailed != 0 || r.FilesVerified == 0 || r.FilesUnchecked == 0 {
			t.Fatalf("%+v, %v", r, err)
		}
	})
}
