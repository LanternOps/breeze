package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

type faultStore struct {
	*mockProvider
	fault  string
	code   syscall.Errno
	staged []string
	hits   int
}

func (p *faultStore) Upload(src, key string) error {
	if p.fault == "object" && strings.Contains(key, "/files/") || p.fault == "publish" && strings.HasSuffix(key, "/manifest.json") {
		p.hits++
		return &os.PathError{Op: "write", Path: key, Err: p.code}
	}
	return p.mockProvider.Upload(src, key)
}

func (p *faultStore) Download(key, dst string) error {
	if key == "snapshots/base/manifest.json" {
		p.hits++
		p.staged = append(p.staged, dst)
		if strings.HasSuffix(p.fault, "stage") {
			return &os.PathError{Op: "write", Path: dst, Err: p.code}
		}
		return p.code
	}
	return p.mockProvider.Download(key, dst)
}

type fallbackLog struct {
	bytes.Buffer
	journal string
	before  []byte
	err     error
}

func (l *fallbackLog) Write(data []byte) (int, error) {
	if bytes.Contains(data, []byte("workspace unavailable, using")) {
		l.before, l.err = os.ReadFile(l.journal)
	}
	return l.Buffer.Write(data)
}

func TestStreamRunStorageFaults(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	src := createTempFile(t, t.TempDir(), "file", "data")
	codes := []syscall.Errno{syscall.ENOSPC, syscall.EDQUOT}
	if runtime.GOOS == "windows" {
		codes = []syscall.Errno{112, 1295}
	}
	for _, fault := range []string{"object", "publish", "download", "stage", "server-download", "server-stage"} {
		for _, code := range codes {
			t.Run(fmt.Sprintf("%s/%d", fault, code), func(t *testing.T) {
				want := runStorageFault(t, src, fault, code, "inmemory")
				got := runStorageFault(t, src, fault, code, "")
				if got != want {
					t.Fatalf("stream %s\nmemory %s", got, want)
				}
			})
		}
	}
}

func runStorageFault(t *testing.T, src, fault string, code syscall.Errno, mode string) (result string) {
	t.Helper()
	t.Setenv("BREEZE_BACKUP_FILE_PASS", mode)
	stage := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		p := &faultStore{mockProvider: newMockProvider(), fault: fault, code: code}
		if fault == "download" || fault == "stage" {
			p.listResult[snapshotRootDir] = []string{"snapshots/base/manifest.json"}
		}
		cfg := BackupConfig{Provider: p, Paths: []string{src}, StagingDir: stage, AgentID: "device"}
		identity := journalIdentity(p, cfg.Paths)
		seedVerifiedJournal(t, stage, identity, "fixed", "")
		logs := &fallbackLog{journal: filepath.Join(defaultTestJournal(t), journalFileName(identity))}
		if strings.HasPrefix(fault, "server-") {
			base := "base"
			cfg.BaseSnapshotID = &base
			cfg.BaseAttestation = &BaseAttestation{ManifestKey: "snapshots/base/manifest.json"}
			cfg.PublishLeaseExpiresAt = time.Now().Add(time.Hour)
			header, err := json.Marshal(journalHeader{SnapshotID: "fixed", Identity: identity, CreatedAt: time.Now(), FormatVersion: journalFormatVersion, DispatchedBaseSnapshotID: base})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(logs.journal, append(header, '\n'), 0600); err != nil {
				t.Fatal(err)
			}
		}
		initial, err := os.ReadFile(logs.journal)
		if err != nil {
			t.Fatal(err)
		}
		old, free := log, fileSpoolFreeSpace
		defer func() { log, fileSpoolFreeSpace = old, free }()
		log = slog.New(slog.NewJSONHandler(logs, nil))
		var workspace string
		fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
			if workspace == "" {
				workspace = dir
			}
			return 1 << 34, 1 << 34, nil
		}
		job, err := NewBackupManager(cfg).RunBackupContext(t.Context(), nil)
		if p.hits == 0 || job == nil {
			t.Fatalf("missing fault or job: %v", err)
		}
		if strings.HasSuffix(fault, "stage") || strings.HasSuffix(fault, "download") {
			if err != nil || job.Status != jobStatusCompleted || job.FilesBackedUp != 1 || job.ReferencedFiles != 0 {
				t.Errorf("expected full backup: %+v %v", job, err)
			}
		} else if err == nil || !strings.Contains(err.Error(), code.Error()) {
			t.Errorf("missing provider error: %v", err)
		}
		if mode == "" {
			if workspace == "" {
				t.Fatal("no workspace")
			}
			if _, err := os.Stat(workspace); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("workspace survived: %v", err)
			}
			if strings.HasSuffix(fault, "stage") {
				if logs.err != nil || !bytes.Equal(initial, logs.before) {
					t.Errorf("journal changed before fallback: %v", logs.err)
				}
				if len(p.staged) != 2 || strings.Count(logs.String(), "workspace unavailable, using") != 1 ||
					!strings.Contains(logs.String(), "base manifest staging") || !strings.Contains(logs.String(), `"pass":"inmemory"`) {
					t.Errorf("bad fallback: %s", logs.String())
				}
			} else if !strings.Contains(logs.String(), `"pass":"streaming"`) || strings.Contains(logs.String(), "workspace unavailable") {
				t.Errorf("provider triggered fallback: %s", logs.String())
			}
		}
		for _, name := range p.staged {
			if _, err := os.Stat(name); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("stage survived: %v", err)
			}
		}
		job.ID = "JOB"
		raw, e := json.Marshal(job)
		if e != nil {
			t.Fatal(e)
		}
		result = fmt.Sprintf("%v\n%v\n%s", err, job.Error, raw)
	})
	return
}

func TestStreamPrepareCancellation(t *testing.T) {
	t.Setenv("BREEZE_BACKUP_FILE_PASS", "")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	old, free := log, fileSpoolFreeSpace
	defer func() { log, fileSpoolFreeSpace = old, free }()
	var logs bytes.Buffer
	log = slog.New(slog.NewJSONHandler(&logs, nil))
	fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
		if dir == os.TempDir() {
			cancel()
			return 0, 0, ctx.Err()
		}
		return 1 << 34, 1 << 34, nil
	}
	m := NewBackupManager(BackupConfig{Provider: newMockProvider(), StagingDir: t.TempDir(), Paths: []string{createTempFile(t, t.TempDir(), "file", "data")}})
	job, err := m.RunBackupContext(ctx, nil)
	if !errors.Is(err, errBackupStopped) || job.Status != jobStatusStopped || strings.Contains(logs.String(), "workspace unavailable") {
		t.Fatalf("cancel: %v %s", err, logs.String())
	}
}

func TestStreamPrivateCopyFull(t *testing.T) {
	t.Setenv("BREEZE_BACKUP_FILE_PASS", "")
	free := fileSpoolFreeSpace
	defer func() { fileSpoolFreeSpace = free }()
	fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
		if strings.HasPrefix(filepath.Base(dir), "breeze-manifest-") {
			if runtime.GOOS == "windows" {
				return 0, 0, syscall.Errno(112)
			}
			return 0, 0, syscall.ENOSPC
		}
		return 1 << 34, 1 << 34, nil
	}
	p := newMockProvider()
	m := NewBackupManager(BackupConfig{Provider: p, StagingDir: t.TempDir(), Paths: []string{createTempFile(t, t.TempDir(), "file", "data")}})
	_, err := m.RunBackupContext(t.Context(), nil)
	if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") || countManifestUploads(p) != 0 {
		t.Fatal(err)
	}
}
