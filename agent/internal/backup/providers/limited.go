package providers

import (
	"context"
	"errors"
	"io"
	"math"
	"strings"
)

var ErrDownloadLimit = errors.New("download exceeds byte limit")

// LimitedDownloader aborts a transfer on the first byte beyond maxBytes.
type LimitedDownloader interface {
	DownloadLimited(ctx context.Context, remotePath, localPath string, maxBytes int64) error
}

type downloadLimitKey struct{}

// WithDownloadLimit returns a context that makes a local store's
// DownloadContext end with ErrDownloadLimit on the first byte beyond
// maxBytes; without it a small manipulated object could unpack until the
// drive is full. Wrappers such as FallbackProvider pass it on. Stores that
// keep objects uncompressed ignore it. A negative maxBytes is no limit.
func WithDownloadLimit(ctx context.Context, maxBytes int64) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, downloadLimitKey{}, maxBytes)
}

func downloadLimit(ctx context.Context) int64 {
	if ctx != nil {
		if n, ok := ctx.Value(downloadLimitKey{}).(int64); ok {
			return n
		}
	}
	return -1
}

// CopyDownload preserves the ordinary path for uncapped transfers. Probe
// one extra byte without ever writing it to the destination.
func CopyDownload(dst io.Writer, src io.Reader, limit int64) error {
	if limit < 0 || limit == math.MaxInt64 { // limit+1 would overflow
		_, err := io.Copy(dst, src)
		return err
	}
	r := io.LimitReader(src, limit+1)
	n, err := io.Copy(dst, io.LimitReader(r, limit))
	if err != nil || n < limit {
		return err
	}
	var extra [1]byte
	if n, err := io.ReadFull(r, extra[:]); n > 0 {
		return ErrDownloadLimit
	} else if err != io.EOF {
		return err
	}
	return nil
}

// IsManifestDiskFull identifies the operator-facing failure produced by
// CheckManifestSpace and ManifestWriteError.
func IsManifestDiskFull(err error) bool {
	return err != nil && strings.HasPrefix(err.Error(), "disk_full: ")
}
