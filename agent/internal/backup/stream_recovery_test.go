package backup

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type recoverySession struct {
	*checkpointSession
	windows []int
	found   map[string]providers.UploadDigest
}

func (p *recoverySession) PrepareUploads([]providers.PlannedUpload) {}
func (p *recoverySession) PrepareRecovery(ctx context.Context, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	p.windows = append(p.windows, len(keys))
	if p.checkpointSession == nil {
		return nil
	}
	p.found = map[string]providers.UploadDigest{}
	for _, k := range keys {
		if d, err := p.fakeIssuer.StoredObjectDigest(ctx, k); err == nil {
			p.found[k] = d
		}
	}
	return nil
}

type recoveryReporter struct{}

func (p *recoverySession) WithRecoveryEvidence(ctx context.Context, report func(string)) context.Context {
	return context.WithValue(ctx, recoveryReporter{}, report)
}
func (p *recoverySession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if d, ok := p.found[key]; ok {
		if h, err := SHA256File(local); err == nil && h == d.SHA256 {
			ctx.Value(recoveryReporter{}).(func(string))("SHA-256 checksum")
			return d, nil
		}
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}
func TestRecoveryTornJournal(t *testing.T) {
	for _, mode := range []string{"seed", "streaming", "inmemory"} {
		t.Run(mode, func(t *testing.T) {
			seed := mode == "seed"
			if mode == "inmemory" {
				t.Setenv("BREEZE_BACKUP_FILE_PASS", mode)
			}
			m, base, root := checkpointManager(t)
			p := &recoverySession{checkpointSession: base}
			m.config.Provider = p
			if !seed {
				m.config.Seed = nil
			}
			for i := range 402 {
				createTempFile(t, root, fmt.Sprint(i), "abc")
			}
			p.fail = true
			if _, err := m.RunBackupContext(t.Context(), nil); err == nil || p.puts.Load() != 403 {
				t.Fatal(err, p.puts.Load())
			}
			dir, _ := m.protectedJournalDir()
			names, _ := filepath.Glob(filepath.Join(dir, "backup-journal-*.jsonl"))
			if len(names) != 1 {
				t.Fatal(dir, names)
			}
			raw, err := os.ReadFile(names[0])
			if err != nil {
				t.Fatal(err)
			}
			at := bytes.Index(raw, []byte(`"sourcePath"`))
			if seed && at >= 0 {
				// Leave complete records before the tear as well as a missing tail.
				at = len(raw)/2 + bytes.Index(raw[len(raw)/2:], []byte(`"sourcePath"`))
			}
			if at < 0 {
				t.Fatal("no file records")
			}
			if err := os.Truncate(names[0], int64(at+7)); err != nil {
				t.Fatal(err)
			}
			var logs bytes.Buffer
			old := log
			log = slog.New(slog.NewJSONHandler(&logs, nil))
			defer func() { log = old }()
			var warning bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewJSONHandler(&warning, nil)))
			defer slog.SetDefault(previous)
			p.fail = false
			p.puts.Store(0)
			job, err := m.RunBackupContext(t.Context(), nil)
			if mode != "inmemory" && !strings.Contains(warning.String(), `"verificationRecordsDropped":"all"`) {
				t.Error("streaming replay reported a record count it cannot know")
			}
			if strings.Count(logs.String(), `"recoveredFiles":403`) != 1 || (!seed && !strings.Contains(logs.String(), `"withoutJournalRecord":403`)) || !strings.Contains(logs.String(), `"SHA-256 checksum":403`) {
				t.Error("missing recovery summary")
			}
			if err != nil || job.Snapshot == nil || job.Snapshot.Size != 1209 || p.puts.Load() != 0 || fmt.Sprint(p.windows) != "[400 3]" {
				t.Fatalf("resume %v puts %d windows %v snapshot %v", err, p.puts.Load(), p.windows, job.Snapshot != nil)
			}
		})
	}
}

func TestRecoveryOrder(t *testing.T) {
	const n = 300000
	dir := testSpool(t)
	p := &recoverySession{}
	pass := streamPass{dir: dir, budget: 2 << 20, id: "current", provider: p, journal: &snapshotJournal{resumed: true}}
	walk := newWalkSink(dir, pass.budget)
	defer closeDecisionTest(t, walk.sorted)
	for i := range n {
		name := fmt.Sprintf("%08d", n-i)
		if err := walk.add(backupFile{snapshotPath: name, sourcePath: name, size: 1}); err != nil {
			t.Fatal(err)
		}
	}
	s, err := pass.join(t.Context(), walk, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, s)
	i := 0
	err = s.emit(t.Context(), func(d fileDecision) error {
		if len(p.windows) != i/400+1 || p.windows[i/400] != 400 || d.file.sourcePath != fmt.Sprintf("%08d", i+1) {
			return fmt.Errorf("unexpected window or order at %d", i)
		}
		i++
		return nil
	})
	if err != nil || i != n || !s.sorted.Spilled() {
		t.Fatal(i, err)
	}
}
