package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// manifestUpload binds the private provider path to the file we created
// and the digest measured as the sink wrote the original spool.
type manifestUpload struct {
	path     string
	identity os.FileInfo
	digest   providers.UploadDigest
}

func checkManifestPath(name string, held os.FileInfo) error {
	named, err := os.Lstat(name)
	if err != nil {
		return fmt.Errorf("manifest staging file unavailable: %w", err)
	}
	if !named.Mode().IsRegular() || isReparsePoint(named) || !os.SameFile(held, named) {
		return errors.New("manifest staging file replaced")
	}
	return nil
}

func (m *manifestUpload) check(name string) error {
	if err := securefs.CheckPrivateDir(filepath.Dir(name)); err != nil {
		return err
	}
	return checkManifestPath(name, m.identity)
}

// The staging parent can be shared. Check its name for substitution, but
// read exclusively from the pinned handle, even after a successful check.
// Providers only get a path in our own private directory in the run scratch area.
func (s *fileSpool) withManifestUpload(ctx context.Context, reader *os.File, digest providers.UploadDigest, publish func(*manifestUpload) error) (err error) {
	held, err := reader.Stat()
	if err != nil {
		return err
	}
	if err := checkManifestPath(reader.Name(), held); err != nil {
		return err
	}
	if held.Size() != digest.Size {
		return errors.New("manifest staging file size changed")
	}
	need := uint64(digest.Size)
	parent := backupScratch(ctx)
	if parent == "" {
		parent = os.TempDir()
	}
	dir, err := os.MkdirTemp(parent, "breeze-manifest-*")
	if err != nil {
		return extsort.WriteError(parent, need, err)
	}
	defer func() {
		if removeErr := os.RemoveAll(dir); removeErr != nil {
			err = errors.Join(err, removeErr)
		}
	}()
	// Restrict inherited ACLs on Windows before writing any data.
	if err := securefs.EnsurePrivateDir(dir); err != nil {
		return extsort.WriteError(dir, need, err)
	}
	if err := securefs.CheckPrivateDir(dir); err != nil {
		return err
	}
	if err := extsort.CheckSpace(dir, need, s.free); err != nil {
		return err
	}
	out, err := os.CreateTemp(dir, "manifest-*.json")
	if err != nil {
		return extsort.WriteError(dir, need, err)
	}
	upload := manifestUpload{path: out.Name(), digest: digest}
	upload.identity, err = out.Stat()
	if err == nil {
		_, err = io.Copy(out, &ctxReader{ctx: ctx, r: io.NewSectionReader(reader, 0, digest.Size)})
	}
	if err = errors.Join(err, out.Close()); err != nil {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		return extsort.WriteError(dir, need, err)
	}
	if err := checkManifestPath(reader.Name(), held); err != nil {
		return err
	}
	return publish(&upload)
}
