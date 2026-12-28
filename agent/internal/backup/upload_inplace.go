package backup

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// ErrInPlaceUploadUnsupported reports a destination that cannot upload a file
// straight from its source and report the digest of the bytes it sent.
var ErrInPlaceUploadUnsupported = errors.New("this backup destination cannot upload a file in place")

// ErrSourceChanged reports a source whose size or modification time no longer
// matches its baseline, or whose upload sent a different number of bytes.
var ErrSourceChanged = errors.New("source file changed during the upload")

// SourceBaseline is a source file's size and modification time, taken when
// the file is known to be settled (for a Hyper-V checkpoint, after the
// capture).
type SourceBaseline struct {
	Size    int64
	ModTime time.Time
}

// StatBaseline returns path's baseline. path must be a regular file.
func StatBaseline(path string) (SourceBaseline, error) {
	info, err := literalpath.Stat(path)
	if err != nil {
		return SourceBaseline{}, err
	}
	if !info.Mode().IsRegular() {
		return SourceBaseline{}, fmt.Errorf("%s is not a regular file", path)
	}
	return SourceBaseline{Size: info.Size(), ModTime: info.ModTime()}, nil
}

func (b SourceBaseline) matches(info os.FileInfo) bool {
	return info.Size() == b.Size && info.ModTime().Equal(b.ModTime)
}

// checkSourceUnchanged stats localPath and compares it with base; when is
// "before" or "after" the upload, for the error.
func checkSourceUnchanged(localPath, when string, base SourceBaseline) error {
	info, err := literalpath.Stat(localPath)
	if errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%w: %s no longer exists %s the upload", ErrSourceChanged, localPath, when)
	}
	if err != nil {
		return fmt.Errorf("stat %s %s the upload: %w", localPath, when, err)
	}
	if !base.matches(info) {
		return fmt.Errorf("%w: %s (%s the upload: size %d, modified %s; baseline: size %d, modified %s)",
			ErrSourceChanged, localPath, when,
			info.Size(), info.ModTime().UTC().Format(time.RFC3339Nano),
			base.Size, base.ModTime.UTC().Format(time.RFC3339Nano))
	}
	return nil
}

// UploadSourceInPlace uploads localPath to remotePath straight from the
// source, with no staged copy, and returns the digest the provider computed
// over the bytes it read and sent — the stored object's content.
//
// The provider must be able to do that (CanUploadInPlace); otherwise, or when
// it answers providers.ErrDigestUnavailable for this upload, the result wraps
// ErrInPlaceUploadUnsupported and nothing is staged. ctx is passed to the
// provider as given: never marked providers.WithImmutableSource, so the S3
// provider takes its sequential path and hashes exactly what it sends (its
// immutable path hashes one read and uploads another). A ctx that already
// carries that mark is refused.
//
// The source must match base before the upload and still match it after,
// and the provider must report base.Size bytes sent; otherwise the result
// wraps ErrSourceChanged, naming the path. The object at remotePath may then
// hold bytes that no snapshot may reference. A cancelled or expired ctx
// returns ctx.Err() itself.
func UploadSourceInPlace(ctx context.Context, provider providers.BackupProvider, localPath, remotePath string, base SourceBaseline) (providers.UploadDigest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return providers.UploadDigest{}, err
	}
	if providers.IsImmutableSource(ctx) {
		return providers.UploadDigest{}, fmt.Errorf("in-place upload of %s: the context marks the source immutable, which would let the provider hash a different read than it sends", localPath)
	}
	du, ok := provider.(providers.DigestUploader)
	if !ok || !CanUploadInPlace(provider) {
		return providers.UploadDigest{}, fmt.Errorf("%w: %T does not report the digest of the bytes it uploads", ErrInPlaceUploadUnsupported, provider)
	}
	if err := checkSourceUnchanged(localPath, "before", base); err != nil {
		return providers.UploadDigest{}, err
	}
	d, err := du.UploadWithDigest(ctx, localPath, remotePath)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return providers.UploadDigest{}, ctxErr
		}
		if errors.Is(err, providers.ErrDigestUnavailable) {
			return providers.UploadDigest{}, fmt.Errorf("%w: %T could not report the digest of %s: %w", ErrInPlaceUploadUnsupported, provider, remotePath, err)
		}
		return providers.UploadDigest{}, err
	}
	if err := checkSourceUnchanged(localPath, "after", base); err != nil {
		return providers.UploadDigest{}, err
	}
	if d.Size != base.Size {
		return providers.UploadDigest{}, fmt.Errorf("%w: %s (%d bytes uploaded, baseline size %d)", ErrSourceChanged, localPath, d.Size, base.Size)
	}
	return d, nil
}

// maxProviderWrapDepth bounds CanUploadInPlace's walk through wrappers.
const maxProviderWrapDepth = 8

// CanUploadInPlace reports whether UploadSourceInPlace can upload through
// provider: whether the provider that actually receives the upload reports
// the digest of the bytes it sent.
//
// leaseGate and providers.FallbackProvider implement DigestUploader whatever
// they wrap and answer ErrDigestUnavailable when the wrapped provider (the
// fallback's primary, where uploads go) has no digest support, so their type
// says nothing: the answer is the wrapped provider's. Any other DigestUploader
// is taken at its word; one that answers ErrDigestUnavailable anyway is still
// refused by UploadSourceInPlace at upload time.
//
// What the helper hands a Hyper-V backup today (execHypervBackup's
// mgr.GetProvider()) is unwrapped: the brokered *storagesession.WriteProvider
// (a DigestUploader that never answers ErrDigestUnavailable), or a
// *providers.S3Provider or *providers.LocalProvider built from the payload or
// agent.yaml; all three answer true. leaseGate is installed only by this
// package's own file backup run, and FallbackProvider only on restore paths;
// both are looked through here so a future caller gets the right answer.
func CanUploadInPlace(provider providers.BackupProvider) bool {
	for range maxProviderWrapDepth {
		switch p := provider.(type) {
		case nil:
			return false
		case *leaseGate:
			if p == nil {
				return false
			}
			provider = p.BackupProvider
		case *providers.FallbackProvider:
			if p == nil {
				return false
			}
			provider = p.Primary()
		default:
			_, ok := provider.(providers.DigestUploader)
			return ok
		}
	}
	return false
}
