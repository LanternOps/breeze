package backup

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

// inPlaceHookProvider is a DigestUploader that runs during() in the middle of
// the upload (after the source was opened, before it is read), then reads the
// source and stores it, reporting the digest of what it read. It records the
// context it was handed.
type inPlaceHookProvider struct {
	*mockProvider
	during    func(ctx context.Context, localPath string)
	digestErr error
	// shortBy makes the reported digest's Size this many bytes short of
	// what was read (a provider that stored a truncated object).
	shortBy int64

	mu        sync.Mutex
	calls     int
	immutable bool
	gotCtx    context.Context
}

func (p *inPlaceHookProvider) UploadWithDigest(ctx context.Context, localPath, remotePath string) (providers.UploadDigest, error) {
	p.mu.Lock()
	p.calls++
	p.immutable = providers.IsImmutableSource(ctx)
	p.gotCtx = ctx
	p.mu.Unlock()
	if p.during != nil {
		p.during(ctx, localPath)
	}
	if p.digestErr != nil {
		return providers.UploadDigest{}, p.digestErr
	}
	if err := ctx.Err(); err != nil {
		return providers.UploadDigest{}, fmt.Errorf("upload of %s: %w", remotePath, err)
	}
	data, err := os.ReadFile(localPath)
	if err != nil {
		return providers.UploadDigest{}, err
	}
	p.mockProvider.mu.Lock()
	p.files[remotePath] = data
	p.mockProvider.mu.Unlock()
	d := digestBytes(data)
	d.Size -= p.shortBy
	return d, nil
}

// setTempDirForTest points os.TempDir at dir on every OS.
func setTempDirForTest(t *testing.T, dir string) {
	t.Helper()
	t.Setenv("TMPDIR", dir)
	t.Setenv("TMP", dir)
	t.Setenv("TEMP", dir)
	if got := os.TempDir(); got != dir {
		t.Fatalf("os.TempDir() = %q, want %q", got, dir)
	}
}

func assertNoStagedCopy(t *testing.T, dirs ...string) {
	t.Helper()
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatalf("read %s: %v", dir, err)
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), stagedCopyPrefix) {
				t.Fatalf("a staged copy %s was written in %s", e.Name(), dir)
			}
		}
	}
}

func TestUploadSourceInPlace_RefusesStagedFallback(t *testing.T) {
	tmp := t.TempDir()
	setTempDirForTest(t, tmp)
	srcDir := t.TempDir()
	src := createTempFile(t, srcDir, "disk.avhdx", "differencing disk bytes")
	base, err := StatBaseline(src)
	if err != nil {
		t.Fatalf("StatBaseline: %v", err)
	}

	t.Run("provider answers ErrDigestUnavailable", func(t *testing.T) {
		p := &inPlaceHookProvider{
			mockProvider: newMockProvider(),
			digestErr:    fmt.Errorf("%w: test", providers.ErrDigestUnavailable),
		}
		_, err := UploadSourceInPlace(context.Background(), p, src, "snapshots/s/disks/disk.avhdx", base)
		if !errors.Is(err, ErrInPlaceUploadUnsupported) {
			t.Fatalf("err = %v, want ErrInPlaceUploadUnsupported", err)
		}
		if !strings.Contains(err.Error(), fmt.Sprintf("%T", p)) {
			t.Fatalf("error %q does not name the provider type %T", err, p)
		}
		if p.calls != 1 {
			t.Fatalf("UploadWithDigest called %d times, want 1", p.calls)
		}
		if len(p.uploadCalls) != 0 {
			t.Fatalf("a staged copy was uploaded: %+v", p.uploadCalls)
		}
		assertNoStagedCopy(t, tmp, srcDir)
	})

	t.Run("provider without digest support is refused up front", func(t *testing.T) {
		plain := newMockProvider()
		for _, p := range []providers.BackupProvider{plain, providers.NewFallbackProvider(plain, providers.NewLocalProvider(t.TempDir()))} {
			_, err := UploadSourceInPlace(context.Background(), p, src, "snapshots/s/disks/disk.avhdx", base)
			if !errors.Is(err, ErrInPlaceUploadUnsupported) {
				t.Fatalf("%T: err = %v, want ErrInPlaceUploadUnsupported", p, err)
			}
			if !strings.Contains(err.Error(), fmt.Sprintf("%T", p)) {
				t.Fatalf("error %q does not name the provider type %T", err, p)
			}
		}
		if len(plain.uploadCalls) != 0 {
			t.Fatalf("a provider that cannot upload in place was used: %+v", plain.uploadCalls)
		}
		assertNoStagedCopy(t, tmp, srcDir)
	})
}

func TestUploadSourceInPlace_FailsWhenSourceChanged(t *testing.T) {
	cases := []struct {
		name   string
		during func(t *testing.T, path string, base SourceBaseline)
	}{
		{"a byte appended", func(t *testing.T, path string, _ SourceBaseline) {
			f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.WriteString("x"); err != nil {
				t.Fatal(err)
			}
			if err := f.Close(); err != nil {
				t.Fatal(err)
			}
		}},
		{"only the modification time moved", func(t *testing.T, path string, base SourceBaseline) {
			later := base.ModTime.Add(2 * time.Second)
			if err := os.Chtimes(path, later, later); err != nil {
				t.Fatal(err)
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			src := createTempFile(t, t.TempDir(), "disk.vhdx", "base disk bytes")
			base, err := StatBaseline(src)
			if err != nil {
				t.Fatalf("StatBaseline: %v", err)
			}
			p := &inPlaceHookProvider{mockProvider: newMockProvider(), during: func(_ context.Context, path string) {
				tc.during(t, path, base)
			}}
			_, err = UploadSourceInPlace(context.Background(), p, src, "snapshots/s/disks/disk.vhdx", base)
			if !errors.Is(err, ErrSourceChanged) {
				t.Fatalf("err = %v, want ErrSourceChanged", err)
			}
			if !strings.Contains(err.Error(), src) {
				t.Fatalf("error %q does not name the source %s", err, src)
			}
		})
	}

	t.Run("changed before the upload started", func(t *testing.T) {
		src := createTempFile(t, t.TempDir(), "disk.vhdx", "base disk bytes")
		base, err := StatBaseline(src)
		if err != nil {
			t.Fatalf("StatBaseline: %v", err)
		}
		if err := os.WriteFile(src, []byte("base disk bytes, grown"), 0o644); err != nil {
			t.Fatal(err)
		}
		p := &inPlaceHookProvider{mockProvider: newMockProvider()}
		_, err = UploadSourceInPlace(context.Background(), p, src, "snapshots/s/disks/disk.vhdx", base)
		if !errors.Is(err, ErrSourceChanged) {
			t.Fatalf("err = %v, want ErrSourceChanged", err)
		}
		if p.calls != 0 {
			t.Fatal("a source that no longer matches its baseline was uploaded")
		}
	})

	t.Run("provider stored fewer bytes than the baseline", func(t *testing.T) {
		src := createTempFile(t, t.TempDir(), "disk.vhdx", "base disk bytes")
		base, err := StatBaseline(src)
		if err != nil {
			t.Fatalf("StatBaseline: %v", err)
		}
		p := &inPlaceHookProvider{mockProvider: newMockProvider(), shortBy: 1}
		_, err = UploadSourceInPlace(context.Background(), p, src, "snapshots/s/disks/disk.vhdx", base)
		if !errors.Is(err, ErrSourceChanged) {
			t.Fatalf("err = %v, want ErrSourceChanged", err)
		}
	})
}

// rewriteOnceKeepingSizeAndTime overwrites path in place with different bytes
// of the same length and puts its modification time back, the change a
// size+mtime check cannot see.
func rewriteOnceKeepingSizeAndTime(t *testing.T, path string, base SourceBaseline) func(int64) {
	var once sync.Once
	return func(int64) {
		once.Do(func() {
			f, err := os.OpenFile(path, os.O_WRONLY, 0)
			if err != nil {
				t.Error(err)
				return
			}
			if _, err := f.WriteAt(bytes.Repeat([]byte{'Z'}, int(base.Size)), 0); err != nil {
				t.Error(err)
			}
			if err := f.Close(); err != nil {
				t.Error(err)
			}
			if err := os.Chtimes(path, base.ModTime, base.ModTime); err != nil {
				t.Error(err)
			}
		})
	}
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestUploadSourceInPlace_DigestIsOfTheStoredBytes(t *testing.T) {
	original := bytes.Repeat([]byte("0123456789abcdef"), 16*1024) // 256 KiB
	src := filepath.Join(t.TempDir(), "disk.avhdx")
	if err := os.WriteFile(src, original, 0o644); err != nil {
		t.Fatal(err)
	}
	base, err := StatBaseline(src)
	if err != nil {
		t.Fatalf("StatBaseline: %v", err)
	}
	store := providers.NewLocalProvider(filepath.Join(t.TempDir(), "store"))
	const key = "snapshots/s/disks/disk.avhdx"

	// The hook runs on the first read the provider reports, so the rest of
	// the upload reads the rewritten bytes.
	ctx := providers.WithUploadProgress(context.Background(), rewriteOnceKeepingSizeAndTime(t, src, base))
	d, err := UploadSourceInPlace(ctx, store, src, key, base)
	if err != nil {
		// Failing the upload is an accepted outcome, but only as a detected
		// change of the source.
		if !errors.Is(err, ErrSourceChanged) {
			t.Fatalf("upload failed with %v, want ErrSourceChanged or a digest of the stored bytes", err)
		}
		return
	}
	dst := filepath.Join(t.TempDir(), "stored")
	if err := store.Download(key, dst); err != nil {
		t.Fatalf("download: %v", err)
	}
	stored, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(stored, original) {
		t.Fatal("control: the rewrite did not land during the upload, so this test proves nothing")
	}
	if d.SHA256 != sha256Hex(stored) || d.Size != int64(len(stored)) {
		t.Fatalf("digest %s/%d does not describe the stored object %s/%d", d.SHA256, d.Size, sha256Hex(stored), len(stored))
	}
}

type ctxKeyForTest struct{}

func TestUploadSourceInPlace_DoesNotMarkImmutableSource(t *testing.T) {
	src := createTempFile(t, t.TempDir(), "disk.vhdx", "base disk bytes")
	base, err := StatBaseline(src)
	if err != nil {
		t.Fatalf("StatBaseline: %v", err)
	}
	p := &inPlaceHookProvider{mockProvider: newMockProvider()}
	ctx := context.WithValue(context.Background(), ctxKeyForTest{}, "caller")
	d, err := UploadSourceInPlace(ctx, p, src, "snapshots/s/disks/disk.vhdx", base)
	if err != nil {
		t.Fatalf("UploadSourceInPlace: %v", err)
	}
	if p.calls != 1 {
		t.Fatalf("UploadWithDigest called %d times, want 1", p.calls)
	}
	if p.immutable {
		t.Fatal("the upload was marked as an immutable source")
	}
	if v, _ := p.gotCtx.Value(ctxKeyForTest{}).(string); v != "caller" {
		t.Fatal("the provider was not handed the caller's context")
	}
	if d != digestBytes([]byte("base disk bytes")) {
		t.Fatalf("digest %+v is not the provider's", d)
	}

	// A caller's context that already carries the mark is refused, not
	// passed on.
	marked := &inPlaceHookProvider{mockProvider: newMockProvider()}
	if _, err := UploadSourceInPlace(providers.WithImmutableSource(context.Background()), marked, src, "k", base); err == nil {
		t.Fatal("an immutable-marked context was accepted")
	}
	if marked.calls != 0 {
		t.Fatal("uploaded through an immutable-marked context")
	}
}

func TestUploadSourceInPlace_CancelledContextReturnsCtxErr(t *testing.T) {
	src := createTempFile(t, t.TempDir(), "disk.vhdx", "base disk bytes")
	base, err := StatBaseline(src)
	if err != nil {
		t.Fatalf("StatBaseline: %v", err)
	}

	t.Run("before the upload", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		p := &inPlaceHookProvider{mockProvider: newMockProvider()}
		_, err := UploadSourceInPlace(ctx, p, src, "k", base)
		if err != context.Canceled {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if p.calls != 0 {
			t.Fatal("uploaded on a cancelled context")
		}
	})

	t.Run("during the upload", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Hour)
		defer cancel()
		p := &inPlaceHookProvider{mockProvider: newMockProvider(), during: func(context.Context, string) { cancel() }}
		_, err := UploadSourceInPlace(ctx, p, src, "k", base)
		if err != context.Canceled {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
	})
}

func TestCanUploadInPlace(t *testing.T) {
	local := providers.NewLocalProvider(t.TempDir())
	plain := newMockProvider()
	cases := []struct {
		name     string
		provider providers.BackupProvider
		want     bool
	}{
		{"nil", nil, false},
		{"local", local, true},
		{"s3", providers.NewS3Provider("bucket", "us-east-1", "a", "b", ""), true},
		{"fake digest uploader", &inPlaceHookProvider{mockProvider: newMockProvider()}, true},
		{"plain provider", plain, false},
		{"fallback over local", providers.NewFallbackProvider(local, plain), true},
		{"fallback over plain", providers.NewFallbackProvider(plain, local), false},
		{"empty fallback", providers.NewFallbackProvider(), false},
		{"brokered storage-session writer", &storagesession.WriteProvider{}, true},
		{"lease gate over local", &leaseGate{BackupProvider: local}, true},
		{"lease gate over plain", &leaseGate{BackupProvider: plain}, false},
		{"lease gate over fallback over plain", &leaseGate{BackupProvider: providers.NewFallbackProvider(plain, local)}, false},
		{"nil lease gate", (*leaseGate)(nil), false},
		{"nil fallback", (*providers.FallbackProvider)(nil), false},
	}
	for _, tc := range cases {
		if got := CanUploadInPlace(tc.provider); got != tc.want {
			t.Errorf("%s: CanUploadInPlace = %v, want %v", tc.name, got, tc.want)
		}
	}
}
