package backup

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/systemstate"
)

func TestBackupRunPrivateScratch(t *testing.T) {
	data := t.TempDir()
	old := journalDataDirFn
	defer func() { journalDataDirFn = old }()
	journalDataDirFn = func() string { return data }
	root := filepath.Join(data, "backup", "restore-work")
	testBackupUploadFolders(t, root, "")
	testBackupUploadFolders(t, root, t.TempDir())
}

func testBackupUploadFolders(t *testing.T, root, stage string) {
	t.Helper()
	for _, pass := range []string{"", "inmemory"} {
		for _, server := range []bool{true, false} {
			t.Run(fmt.Sprintf("pass=%s/server=%t/configured=%t", pass, server, stage != ""), func(t *testing.T) {
				t.Setenv("BREEZE_BACKUP_FILE_PASS", pass)
				p := newMockProvider()
				oldCollect := collectSystemState
				defer func() { collectSystemState = oldCollect }()
				collectSystemState = func(ctx context.Context, opts systemstate.CollectOptions) (*systemstate.SystemStateManifest, string, error) {
					refreshUploadLease(ctx, p, "lease")
					if !isWithinDir(opts.StagingDir, root) {
						t.Errorf("state collection outside scratch: %q", opts.StagingDir)
					}
					dir, err := os.MkdirTemp(opts.StagingDir, "breeze-systemstate-*")
					if err != nil {
						t.Fatal(err)
					}
					createTempFile(t, dir, "services.txt", "svc")
					return &systemstate.SystemStateManifest{
						Platform: "test", Artifacts: []systemstate.Artifact{{
							Name: "services", Category: "services", Path: "services.txt", SizeBytes: 3,
							Checksum: fmt.Sprintf("%x", sha256.Sum256([]byte("svc"))),
						}},
					}, dir, nil
				}
				cfg := BackupConfig{StagingDir: stage, Provider: p, SystemStateEnabled: true, Paths: []string{createTempFile(t, t.TempDir(), "file", "data")}, AgentID: "device"}
				id := "base"
				key := "snapshots/" + id + "/manifest.json"
				b := []byte(fmt.Sprintf(`{"id":"base","backupIdentity":%q,"files":[]}`, NewBackupManager(cfg).runBackupIdentity()))
				p.files[key] = b
				if server {
					cfg.BaseSnapshotID = &id
					cfg.PublishLeaseExpiresAt = time.Now().Add(24 * time.Hour)
					cfg.BaseAttestation = &BaseAttestation{ManifestKey: key, ManifestSize: int64(len(b)), ManifestSHA256: fmt.Sprintf("%x", sha256.Sum256(b))}
				}
				job, err := NewBackupManager(cfg).RunBackupContext(t.Context(), nil)
				if err != nil || job.Status != jobStatusCompleted {
					t.Fatalf("%+v %v", job, err)
				}
				if len(p.downloadCalls) == 0 || len(p.uploadCalls) == 0 {
					t.Fatalf("missing transfers: %+v %+v", p.downloadCalls, p.uploadCalls)
				}
				for _, c := range p.downloadCalls {
					if !isWithinDir(c.localPath, root) {
						t.Errorf("download %v", c)
					}
				}
				staged := false
				for _, c := range p.uploadCalls {
					if strings.HasPrefix(filepath.Base(c.localPath), stagedCopyPrefix) {
						staged = true
						if stage != "" {
							if filepath.Dir(c.localPath) != stage {
								t.Errorf("copy %q outside configured folder %q", c.localPath, stage)
							}
							continue
						}
					}
					if !isWithinDir(c.localPath, root) {
						t.Errorf("upload %v", c)
					}
				}
				if !staged {
					t.Error("expected staged upload")
				}
				if _, err := os.Stat(filepath.Dir(p.downloadCalls[0].localPath)); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("scratch retained: %v", err)
				}
			})
		}
	}
}

func TestBackupScratchFallback(t *testing.T) {
	blocked := createTempFile(t, t.TempDir(), "data", "occupied")
	old := journalDataDirFn
	defer func() { journalDataDirFn = old }()
	journalDataDirFn = func() string { return blocked }
	dir, ephemeral, release, err := newBackupScratch()
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Dir(dir)
	if !ephemeral || filepath.Dir(root) != filepath.Clean(os.TempDir()) {
		t.Errorf("expected temporary private root, got %q ephemeral=%t", root, ephemeral)
	}
	if _, err := os.Stat(filepath.Join(dir, "ready")); err != nil {
		t.Error(err)
	}
	release()
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("root still present: %v", err)
	}

	primary := privateTestLocalProvider(t, privateStoreTempDir(t))
	manager := NewBackupManager(BackupConfig{Provider: primary, Paths: []string{createTempFile(t, t.TempDir(), "file", "data")}})
	job, err := manager.RunBackupContext(t.Context(), nil)
	if err != nil || job.Status != jobStatusCompleted || job.Snapshot == nil {
		t.Fatalf("backup with temporary scratch: %+v, %v", job, err)
	}
	vault, err := NewVaultManager(VaultConfig{VaultPath: privateStoreTempDir(t), RetentionCount: 5, Enabled: true}, primary)
	if err != nil {
		t.Fatal(err)
	}
	result, err := vault.SyncAfterBackup(job.Snapshot.ID)
	if err != nil || result == nil || !result.ManifestVerified {
		t.Fatalf("vault with temporary scratch: %+v, %v", result, err)
	}
}
