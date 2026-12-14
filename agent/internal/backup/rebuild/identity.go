package rebuild

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// enrollmentKeys are the agent.yaml keys applyNewIdentity removes so a
// rebuilt "new identity" machine re-enrolls from scratch instead of
// colliding with the source device's identity. org_id/site_id are
// deliberately KEPT — they let the fresh enrollment land back in the same
// org/site — as are server_url and every other non-identity setting.
var enrollmentKeys = []string{"agent_id", "device_id", "auth_token", "watchdog_auth_token", "helper_auth_token"}

func identity(ctx context.Context, r *run) error {
	switch r.opts.Identity {
	case IdentityOriginal:
		if r.opts.Marker == nil {
			r.warn("no recovery marker given; the server will not auto-complete this recovery")
			return nil
		}
		return writeRecoveryMarker(r, r.staging, filepath.Join("var", "lib", "breeze"))
	case IdentityNew:
		return applyNewIdentity(r.staging)
	default:
		return fmt.Errorf("unknown identity mode %q", r.opts.Identity)
	}
}

// writeRecoveryMarker writes r.opts.Marker (non-nil) as recovery-marker.json
// in dir, the restored agent's data dir that its heartbeat reads
// (heartbeat.LoadRecoveryMarker(config.GetDataDir())): /var/lib/breeze on
// Linux, <root volume>\ProgramData\Breeze\data on Windows. Used by both
// engines.
func writeRecoveryMarker(r *run, root, dir string) error {
	tree, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer func() { _ = tree.Close() }()
	if err := tree.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(map[string]string{
		"recoveryId": r.opts.Marker.RecoveryID, "nonce": r.opts.Marker.Nonce,
		"snapshotId": r.opts.SnapshotID, "completedAt": time.Now().UTC().Format(time.RFC3339),
	}, "", "  ")
	if err != nil {
		return err
	}
	return tree.WriteFile(filepath.Join(dir, "recovery-marker.json"), data, 0o600)
}

// applyNewIdentity makes the tree boot as a fresh machine: empty machine-id
// (systemd regenerates it on first boot), "-restored" hostname, no
// enrollment credentials or secrets.
func applyNewIdentity(root string) error {
	tree, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer func() { _ = tree.Close() }()
	if err := tree.WriteFile(filepath.Join("etc", "machine-id"), []byte{}, 0o644); err != nil {
		return err
	}
	if err := tree.Remove(filepath.Join("var", "lib", "dbus", "machine-id")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if hn, err := tree.ReadFile(filepath.Join("etc", "hostname")); err == nil {
		name := strings.TrimSpace(string(hn))
		if name != "" && !strings.HasSuffix(name, "-restored") {
			if err := tree.WriteFile(filepath.Join("etc", "hostname"), []byte(name+"-restored\n"), 0o644); err != nil {
				return err
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := removeSecretsAndTempsAt(tree, filepath.Join("etc", "breeze")); err != nil {
		return err
	}
	return stripEnrollmentAt(tree, filepath.Join("etc", "breeze", "agent.yaml"))
}

// secretsAndTempFiles are every file an "identity: new" pass deletes from
// the agent's config dir: secrets.yaml itself, plus the temp files a
// crashed writer can leave behind for it (config.writeYAMLFile's ".tmp",
// config.atomicWriteFile's ".partial") and for agent.yaml — whose own
// content survives, since stripEnrollment edits it rather than deleting it.
func secretsAndTempFiles(dir string) []string {
	return []string{
		filepath.Join(dir, "secrets.yaml"),
		filepath.Join(dir, "secrets.yaml.tmp"),
		filepath.Join(dir, "secrets.yaml.partial"),
		filepath.Join(dir, "agent.yaml.tmp"),
		filepath.Join(dir, "agent.yaml.partial"),
	}
}

// removeSecretsAndTemps deletes secretsAndTempFiles(dir), warn-free but
// error-propagating: a missing file is fine, anything else is not (18b
// row 4; shared by both engines' "identity: new").
func removeSecretsAndTempsAt(tree *os.Root, dir string) error {
	for _, f := range secretsAndTempFiles(dir) {
		if err := tree.Remove(f); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("delete %s: %w", filepath.Base(f), err)
		}
	}
	return nil
}

// stripEnrollment deletes enrollmentKeys from an agent.yaml document,
// leaving every other setting (server_url, log_level, org_id, site_id, ...)
// untouched. A missing file is not an error — a rebuilt tree with no agent
// config yet is fine as-is.
func stripEnrollmentAt(tree *os.Root, agentYAML string) error {
	data, err := tree.ReadFile(agentYAML)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var doc map[string]any
	if err := yaml.Unmarshal(data, &doc); err != nil {
		return fmt.Errorf("parse %s: %w", agentYAML, err)
	}
	for _, k := range enrollmentKeys {
		delete(doc, k)
	}
	out, err := yaml.Marshal(doc)
	if err != nil {
		return err
	}
	return tree.WriteFile(agentYAML, out, 0o644)
}

// encryption is a recorded no-op on the Linux engine: LUKS sources are
// refused at preflight (layout.Assess's ReasonLUKS guard) and BitLocker is
// the Windows engine's job (a later wave). The phase still appears in
// Result.Phases (as skipped) so every platform reports the same phases.
func encryption(_ context.Context, r *run) error {
	r.recordSkipped(PhaseEncryption, "no encryption to re-apply on the Linux engine")
	return nil
}
