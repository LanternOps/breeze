package main

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

// TestPrintProtocolInfoReportsAllProtocols: --protocol-info names every
// storage protocol this build implements, including the ones at 0, so the
// main agent can tell "implements none" apart from "predates the field".
func TestPrintProtocolInfoReportsAllProtocols(t *testing.T) {
	var buf bytes.Buffer
	if err := printProtocolInfo(&buf); err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(buf.Bytes(), &fields); err != nil {
		t.Fatalf("invalid protocol output %q: %v", buf.String(), err)
	}
	// Every helper that can save parts can do so for a later backup too.
	wantAuto := backupSeedProtocolVersion == 1
	if raw, present := fields["backupSeedAutoSlice"]; present != wantAuto || present && string(raw) != "true" {
		t.Fatalf("unexpected auto slice capability in %s", buf.String())
	}
	delete(fields, "backupSeedAutoSlice")
	got := make(map[string]int, len(fields))
	for k, raw := range fields {
		var version int
		if err := json.Unmarshal(raw, &version); err != nil || string(raw) == "null" {
			t.Fatalf("expected numeric version for %s in %s", k, buf.String())
		}
		got[k] = version
	}
	for _, k := range []string{"backupReadProtocolVersion", "backupIntegrityProtocolVersion", "backupWriteProtocolVersion", "backupHypervCheckpointProtocolVersion", "backupManifestProtocolVersion", "backupSeedProtocolVersion"} {
		if _, ok := got[k]; !ok {
			t.Fatalf("missing %s in %s", k, buf.String())
		}
	}
	if len(got) != 6 {
		t.Fatalf("unexpected keys in %s", buf.String())
	}
	if got["backupSeedProtocolVersion"] != backupSeedProtocolVersion {
		t.Fatalf("seed = %d, want %d", got["backupSeedProtocolVersion"], backupSeedProtocolVersion)
	}
	if got["backupManifestProtocolVersion"] != 1 {
		t.Fatalf("manifest = %d, want 1", got["backupManifestProtocolVersion"])
	}
	if got["backupReadProtocolVersion"] != storagesession.ProtocolVersion {
		t.Fatalf("read = %d, want %d", got["backupReadProtocolVersion"], storagesession.ProtocolVersion)
	}
	if got["backupIntegrityProtocolVersion"] != backup.IntegrityProtocolVersion {
		t.Fatalf("integrity = %d, want %d", got["backupIntegrityProtocolVersion"], backup.IntegrityProtocolVersion)
	}
	if got["backupWriteProtocolVersion"] != storagesession.WriteProtocolVersion {
		t.Fatalf("write = %d, want %d", got["backupWriteProtocolVersion"], storagesession.WriteProtocolVersion)
	}
}

// TestProtocolVersionsThisBuildImplements pins the values this build
// reports: brokered reads, integrity protocol 2 (snapshot attestations, a
// verified incremental base, and attestation checks at every restore) and
// write protocol 1 (backups to S3
// through a write-scoped storage session, under the server-issued snapshot
// id). Raising a value is what tells the server the helper implements that
// protocol.
func TestProtocolVersionsThisBuildImplements(t *testing.T) {
	if backup.IntegrityProtocolVersion != 2 {
		t.Fatalf("IntegrityProtocolVersion = %d, want 2", backup.IntegrityProtocolVersion)
	}
	if storagesession.WriteProtocolVersion != 2 {
		t.Fatalf("WriteProtocolVersion = %d, want 2", storagesession.WriteProtocolVersion)
	}
	// The Hyper-V checkpoint capability is its own field (#13125 W06): 1 =
	// backs up with backupMethod "checkpoint" and restores
	// hyperv_checkpoint snapshots. The write protocol stays 2.
	if hypervCheckpointProtocolVersion != 1 {
		t.Fatalf("hypervCheckpointProtocolVersion = %d, want 1", hypervCheckpointProtocolVersion)
	}
	var buf bytes.Buffer
	if err := printProtocolInfo(&buf); err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(buf.Bytes(), &got); err != nil {
		t.Fatalf("decode --protocol-info output %q: %v", buf.String(), err)
	}
	if got["backupHypervCheckpointProtocolVersion"] != float64(1) || got["backupWriteProtocolVersion"] != float64(2) {
		t.Fatalf("--protocol-info = %s, want backupHypervCheckpointProtocolVersion 1 and backupWriteProtocolVersion 2", buf.String())
	}
}

func TestHelperManifestStaging(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	old := helperStagingDir
	helperStagingDir = t.TempDir()
	defer func() { helperStagingDir = old }()
	slot, release, err := providers.ManifestSpool("")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if filepath.Dir(slot) != filepath.Join(helperStagingDir, "manifest-reads") {
		t.Fatalf("spool %s outside staging %s", slot, helperStagingDir)
	}
}
