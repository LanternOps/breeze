package bmr

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/systemstate"
)

// ErrNoSystemState is returned by DownloadSystemState when
// snapshots/<id>/system-state/manifest.json does not exist and expect was
// false — "this snapshot never captured system state", not an error.
var ErrNoSystemState = errors.New("bmr: no system state found in snapshot")

// ErrNoSystemStateArtifacts is returned by DownloadSystemState when expect
// was true and the manifest decoded to zero artifacts — a contradiction
// with the caller's knowledge that the snapshot carries system state, so
// the caller can name it distinctly from a missing manifest (#5412).
var ErrNoSystemStateArtifacts = errors.New("bmr: system-state manifest has no artifacts")

// DownloadSystemState fetches snapshots/<id>/system-state/manifest.json and
// every artifact into stagingDir, verifying each checksum before returning.
//
// Unlike applySystemState's artifact loop (best-effort: a bad artifact is
// discarded and logged as a warning so a live recovery still applies
// whatever it can), DownloadSystemState fails hard on the FIRST verification
// problem it hits. It exists for callers — the rebuild engine's preflight
// phase — whose whole point is to refuse before any write happens, never to
// silently proceed past a corrupted artifact. expect=true makes a missing
// manifest a hard error (the caller already knows the snapshot advertises
// system state, e.g. via layout/bootstrap metadata); expect=false returns
// the sentinel ErrNoSystemState so the caller can treat "nothing to
// restore" as a soft outcome. The caller owns stagingDir — it is neither
// created nor removed here.
func DownloadSystemState(ctx context.Context, provider providers.BackupProvider, snapshotID string, expect bool, stagingDir string) (*systemstate.SystemStateManifest, []string, error) {
	return DownloadSystemStateVerified(ctx, provider, snapshotID, expect, stagingDir, nil)
}

// DownloadSystemStateVerified is DownloadSystemState under a snapshot
// integrity expectation. In attested mode the state manifest must match the
// attested system_state_manifest object before it is parsed (an attestation
// without that object while the snapshot carries system state fails
// closed), and every artifact must carry a checksum and match it exactly.
// Without an attested expectation the checks are DownloadSystemState's
// earlier ones; the unattested-snapshot warning is the caller's to add, once
// per result.
func DownloadSystemStateVerified(ctx context.Context, provider providers.BackupProvider, snapshotID string, expect bool, stagingDir string, e *integrity.Expectation) (*systemstate.SystemStateManifest, []string, error) {
	data, fetchWarnings, dlErr, fatalErr := fetchSystemStateManifest(ctx, provider, snapshotID, expect, e)
	if fatalErr != nil {
		return nil, nil, fatalErr
	}
	if dlErr != nil {
		// ErrNoSystemState means "this snapshot never captured system
		// state" — a legitimate, common outcome preflight treats as a soft
		// warning. That can ONLY be concluded when the provider positively
		// confirms the object doesn't exist (errors.Is ErrObjectNotFound —
		// see its doc comment). Any other error (timeout, auth failure,
		// network blip, ...) is NOT "confirmed absent": returning the
		// sentinel for it would make preflight silently proceed into
		// destructive phases after a mere transport failure, exactly the
		// fail-open bug ErrObjectNotFound exists to prevent.
		if errors.Is(dlErr, providers.ErrObjectNotFound) {
			if expect {
				return nil, nil, fmt.Errorf("bmr: snapshot advertises system state but system-state/manifest.json is missing: %w", dlErr)
			}
			return nil, nil, ErrNoSystemState
		}
		return nil, nil, fmt.Errorf("bmr: download system-state manifest: %w", dlErr)
	}

	var stateManifest systemstate.SystemStateManifest
	if err := json.Unmarshal(data, &stateManifest); err != nil {
		return nil, nil, fmt.Errorf("bmr: decode state manifest: %w", err)
	}

	warnings := fetchWarnings
	if blocking := intersectStrings(stateManifest.RequiredSteps, stateManifest.IncompleteSteps); len(blocking) > 0 {
		return nil, nil, fmt.Errorf("bmr: required system-state steps incomplete: %s", strings.Join(blocking, ", "))
	}
	if nonRequired := subtractStrings(stateManifest.IncompleteSteps, stateManifest.RequiredSteps); len(nonRequired) > 0 {
		warnings = append(warnings, fmt.Sprintf("system state capture incomplete for non-required steps: %s", strings.Join(nonRequired, ", ")))
	}
	if expect && len(stateManifest.Artifacts) == 0 {
		return nil, nil, ErrNoSystemStateArtifacts
	}

	for _, artifact := range stateManifest.Artifacts {
		if ctx != nil && ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
		localPath, pathErr := resolveStagingArtifactPath(stagingDir, artifact.Path)
		if pathErr != nil {
			return nil, nil, fmt.Errorf("artifact %s (%s): %w", artifact.Name, artifact.Path, pathErr)
		}
		if mkErr := os.MkdirAll(filepath.Dir(localPath), 0o750); mkErr != nil {
			return nil, nil, fmt.Errorf("artifact %s (%s): create dir: %w", artifact.Name, artifact.Path, mkErr)
		}
		if artifact.LinkTarget != "" {
			if rmErr := os.Remove(localPath); rmErr != nil && !os.IsNotExist(rmErr) {
				return nil, nil, fmt.Errorf("artifact %s (%s): clear existing path: %w", artifact.Name, artifact.Path, rmErr)
			}
			if symErr := symlinkFile(artifact.LinkTarget, localPath); symErr != nil {
				return nil, nil, fmt.Errorf("artifact %s (%s): create symlink: %w", artifact.Name, artifact.Path, symErr)
			}
			continue
		}
		remoteKey := path.Join(snapshotRootDir, snapshotID, systemStatePath, artifact.Path)
		if dlErr := integrity.DownloadUpTo(ctx, provider, remoteKey, localPath, artifact.SizeBytes, e); dlErr != nil {
			_ = os.Remove(localPath)
			return nil, nil, fmt.Errorf("artifact %s (%s): download: %w", artifact.Name, artifact.Path, artifactCheckError(dlErr, e))
		}
		if verifyErr := checkStagedArtifact(localPath, artifact, e); verifyErr != nil {
			_ = os.Remove(localPath)
			return nil, nil, fmt.Errorf("artifact %s (%s): %w", artifact.Name, artifact.Path, verifyErr)
		}
		if artifact.Checksum == "" {
			warnings = append(warnings, fmt.Sprintf("artifact %s (%s) has no checksum (older manifest schema), unverified", artifact.Name, artifact.Path))
		}
		warnings = append(warnings, applyArtifactMetadata(localPath, artifact)...)
	}
	return &stateManifest, warnings, nil
}

// systemStateManifestKey is snapshots/<id>/system-state/manifest.json.
func systemStateManifestKey(snapshotID string) string {
	return path.Join(snapshotRootDir, snapshotID, systemStatePath, "manifest.json")
}

// fetchSystemStateManifest downloads a snapshot's system-state manifest.
// It returns the bytes, or one of two errors:
//
//   - dlErr: the object could not be downloaded; the caller classifies it
//     exactly as before (absent vs. expected vs. transport failure).
//   - fatalErr: the recovery must fail whether or not system state was
//     expected — an integrity failure, a local I/O failure, or, in attested
//     mode, a state manifest the attestation does not cover while the
//     snapshot carries one (expect, or the object exists in storage), an
//     attested one that cannot be read, or an unattested one whose absence
//     storage does not confirm (any failure other than ErrObjectNotFound).
//
// Without an attested expectation this is the plain download it always was.
func fetchSystemStateManifest(ctx context.Context, provider providers.BackupProvider, snapshotID string, expect bool, e *integrity.Expectation) (data []byte, warnings []string, dlErr error, fatalErr error) {
	key := systemStateManifestKey(snapshotID)
	if e.Attested() {
		if _, ok := e.Object(integrity.RoleSystemStateManifest); ok {
			data, warnings, err := integrity.FetchControlObject(ctx, provider, e, integrity.RoleSystemStateManifest, key, "")
			if err != nil {
				return nil, nil, nil, fmt.Errorf("bmr: system-state manifest integrity check: %w", err)
			}
			return data, warnings, nil, nil
		}
		notAttested := fmt.Errorf("bmr: system-state manifest: %w: %s", integrity.ErrObjectNotAttested, integrity.RoleSystemStateManifest)
		if expect {
			return nil, nil, nil, notAttested
		}
		// Only a state manifest that is confirmed absent may pass without
		// an attested digest; one that exists is refused unparsed, and one
		// whose presence cannot be established fails the step.
		_, probeErr := downloadToTemp(provider, key)
		switch {
		case probeErr == nil:
			return nil, nil, nil, notAttested
		case errors.Is(probeErr, providers.ErrObjectNotFound):
			return nil, nil, probeErr, nil
		default:
			return nil, nil, nil, fmt.Errorf("bmr: probe system-state manifest: %w", probeErr)
		}
	}
	data, err := downloadToTemp(provider, key)
	if err != nil {
		var readErr *tempReadError
		if errors.As(err, &readErr) {
			return nil, nil, nil, err
		}
		return nil, nil, err, nil
	}
	return data, nil, nil, nil
}

// tempReadError is a local failure (temp file create/read), not a download
// failure: callers never read it as "the object is absent".
type tempReadError struct{ err error }

func (e *tempReadError) Error() string { return e.err.Error() }
func (e *tempReadError) Unwrap() error { return e.err }

// downloadToTemp downloads key into a temporary file, returns its bytes and
// removes the file.
func downloadToTemp(provider providers.BackupProvider, key string) ([]byte, error) {
	tmpFile, tmpErr := os.CreateTemp("", "bmr-state-manifest-*.json")
	if tmpErr != nil {
		return nil, &tempReadError{fmt.Errorf("bmr: create temp: %w", tmpErr)}
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Close()
	defer func() { _ = os.Remove(tmpPath) }()
	if err := provider.Download(key, tmpPath); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(tmpPath)
	if err != nil {
		return nil, &tempReadError{fmt.Errorf("bmr: read state manifest: %w", err)}
	}
	return data, nil
}

// checkStagedArtifact checks a downloaded system-state artifact. In attested
// mode it must carry a checksum and match its size and SHA-256 exactly
// (integrity.CheckStoredBytes); otherwise verifyArtifactIntegrity's earlier
// rules apply (size always, checksum when recorded).
func checkStagedArtifact(localPath string, artifact systemstate.Artifact, e *integrity.Expectation) error {
	if !e.Attested() {
		return verifyArtifactIntegrity(localPath, artifact)
	}
	if _, err := integrity.CheckStoredBytes(localPath, integrity.Stored{Size: artifact.SizeBytes, SHA256: artifact.Checksum}, e); err != nil {
		return artifactCheckError(err, e)
	}
	return nil
}

// artifactCheckError names the failure code of an attested artifact.
func artifactCheckError(err error, e *integrity.Expectation) error {
	if code := integrity.FailureCode(err); e.Attested() && code != "" {
		return fmt.Errorf("%w (%s)", err, code)
	}
	return err
}
