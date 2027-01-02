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
	dir, err := privateManifestDir(ctx, need)
	if err != nil {
		return err
	}
	defer func() {
		if removeErr := os.RemoveAll(dir); removeErr != nil {
			err = errors.Join(err, removeErr)
		}
	}()
	if err := extsort.CheckSpace(dir, need, s.free); err != nil {
		return err
	}
	upload, err := stagePrivateFile(dir, "manifest-*.json", digest, func(out io.Writer) error {
		_, err := io.Copy(out, &ctxReader{ctx: ctx, r: io.NewSectionReader(reader, 0, digest.Size)})
		return err
	})
	if err != nil {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		return err
	}
	if err := checkManifestPath(reader.Name(), held); err != nil {
		return err
	}
	return publish(&upload)
}

// privateManifestDir creates the folder a provider reads manifest files from,
// in the run's scratch area. The caller removes it.
func privateManifestDir(ctx context.Context, need uint64) (string, error) {
	parent := backupScratch(ctx)
	if parent == "" {
		parent = os.TempDir()
	}
	dir, err := os.MkdirTemp(parent, "breeze-manifest-*")
	if err != nil {
		return "", extsort.WriteError(parent, need, err)
	}
	// Restrict inherited ACLs on Windows before writing any data.
	if err = extsort.WriteError(dir, need, securefs.EnsurePrivateDir(dir)); err == nil {
		err = securefs.CheckPrivateDir(dir)
	}
	if err != nil {
		if removeErr := os.RemoveAll(dir); removeErr != nil {
			err = errors.Join(err, removeErr)
		}
		return "", err
	}
	return dir, nil
}

// stagePrivateFile creates a file in a private directory and binds the upload
// to it. Callers that learn the digest while writing set it afterwards.
func stagePrivateFile(dir, pattern string, digest providers.UploadDigest, write func(io.Writer) error) (manifestUpload, error) {
	need := uint64(max(digest.Size, 1))
	out, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return manifestUpload{}, extsort.WriteError(dir, need, err)
	}
	upload := manifestUpload{path: out.Name(), digest: digest}
	upload.identity, err = out.Stat()
	if err == nil {
		err = write(out)
	}
	return upload, extsort.WriteError(dir, need, errors.Join(err, out.Close()))
}
