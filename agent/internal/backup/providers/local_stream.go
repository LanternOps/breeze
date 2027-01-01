package providers

import (
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"strings"
)

// StreamObject implements ObjectStreamer. It opens the object as
// downloadBounded does; openStore and objectRelative decide which paths are
// allowed. A limit on ctx (WithDownloadLimit) applies.
func (p *LocalProvider) StreamObject(ctx context.Context, remotePath string, start func() io.Writer) error {
	if remotePath == "" {
		return errors.New("remote path is required")
	}
	tree, err := p.openStore(false)
	if errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%w: %s", ErrObjectNotFound, err)
	}
	if err != nil {
		return err
	}
	defer func() { _ = tree.Close() }()
	key, err := p.objectRelative(tree, remotePath)
	if err != nil {
		return err
	}
	source, err := tree.Open(key)
	if errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%w: %s", ErrObjectNotFound, err)
	}
	if err != nil {
		return fmt.Errorf("open backup object: %w", err)
	}
	defer func() { _ = source.Close() }()
	info, err := source.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("backup object is not a regular file")
	}
	var reader io.Reader = &contextReader{ctx: ctx, reader: source}
	if strings.HasSuffix(remotePath, ".gz") {
		zipped, err := gzip.NewReader(reader)
		if err != nil {
			return fmt.Errorf("open compressed object: %w", err)
		}
		defer func() { _ = zipped.Close() }()
		reader = zipped
	}
	if err := CopyDownload(DownloadProgressWriter(ctx, start()), reader, downloadLimit(ctx)); err != nil {
		return fmt.Errorf("copy backup object: %w", err)
	}
	return nil
}
