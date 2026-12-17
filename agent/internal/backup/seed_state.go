package backup

import (
	"errors"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/securefs"
)

type seedState struct {
	probe, config *os.Root
}

func (s *seedState) close() {
	_ = s.config.Close()
	_ = s.probe.Close()
}

// Pin both levels before the provider can block. Stale cleanup or delayed
// completion must not create state for an absent series.
func openSeedState(dir string, create bool) (*seedState, error) {
	stagePath := filepath.Dir(filepath.Dir(dir))
	if !create {
		if _, err := os.Lstat(stagePath); err != nil {
			return nil, err
		}
	}
	stage, err := openStateRoot(stagePath)
	if err != nil {
		return nil, err
	}
	defer func() { _ = stage.Close() }()
	probe, err := openStateChild(stage, "seed", create)
	if err != nil {
		return nil, err
	}
	config, err := openStateChild(probe, filepath.Base(dir), create)
	if err != nil {
		_ = probe.Close()
		return nil, err
	}
	return &seedState{probe, config}, nil
}

func openStateRoot(path string) (*os.Root, error) {
	if !filepath.IsAbs(path) {
		return nil, &StateDirError{Path: path, Reason: "the state folder path is not absolute"}
	}
	root, err := openSpoolLeaf(path)
	if err != nil {
		return nil, &StateDirError{Path: path, Reason: err.Error()}
	}
	return root, nil
}

// Only create missing children. Never tighten permissions on an existing
// directory and thereby trust files planted while it was shared.
func openStateChild(parent *os.Root, name string, create bool) (*os.Root, error) {
	path := filepath.Join(parent.Name(), name)
	info, err := parent.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		if !create {
			return nil, err
		}
		if err := securefs.EnsurePrivateDirInRoot(parent, name); err != nil {
			return nil, err
		}
		info, err = parent.Lstat(name)
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || isReparsePoint(info) {
		return nil, &StateDirError{Path: path, Reason: "expected a private directory"}
	}
	root, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	if err := verifySpoolRoot(root, info); err != nil {
		_ = root.Close()
		return nil, &StateDirError{Path: path, Reason: err.Error()}
	}
	return root, nil
}

func stateFileExists(root *os.Root, name string) (bool, error) {
	info, err := root.Lstat(name)
	return regularOrMissing(filepath.Join(root.Name(), name), info, err)
}

// Use the spool lock's process claim and OS lock, with a strict no-follow
// open even for links pointing back into the same private directory.
func lockSeedFile(root *os.Root, name string) (func(), error) {
	return acquireFileLock(filepath.Join(root.Name(), name), func() (*os.File, error) {
		exists, err := stateFileExists(root, name)
		if err != nil {
			return nil, err
		}
		if !exists {
			f, err := root.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
			if !errors.Is(err, os.ErrExist) {
				return f, err
			}
		}
		return securefs.OpenRegularInRoot(root, name, true)
	})
}
