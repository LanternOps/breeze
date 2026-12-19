package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

type recoverySession struct {
	*checkpointSession
	windows         []int
	writer          *storagesession.WriteProvider
	old             bool
	hits            int
	started, second chan struct{}
	once            sync.Once
}

func (p *recoverySession) SeparateHeadBudget() bool { return !p.old }
func (p *recoverySession) RecoveryHits(keys []string) int {
	if p.writer != nil {
		return p.writer.RecoveryHits(keys)
	}
	return min(len(keys), p.hits)
}
func (p *recoverySession) PrepareUploads(plan []providers.PlannedUpload) {
	if p.writer != nil {
		p.writer.PrepareUploads(plan)
	}
}
func (p *recoverySession) PrepareRecovery(ctx context.Context, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	p.windows = append(p.windows, len(keys))
	if p.writer == nil {
		return nil
	}
	return p.writer.PrepareRecovery(ctx, keys)
}
func (p *recoverySession) WithRecoveryEvidence(ctx context.Context, report func(string)) context.Context {
	if p.writer == nil {
		return ctx
	}
	return p.writer.WithRecoveryEvidence(ctx, report)
}
func (p *recoverySession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if p.writer != nil && strings.Contains(key, "/files/") {
		p.once.Do(func() {
			close(p.started)
			select {
			case <-p.second:
			case <-time.After(5 * time.Second):
				p.t.Error("next HEAD waited for upload drain")
			}
		})
		return p.writer.UploadWithDigest(ctx, local, key)
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func (p *recoverySession) resumeWriter(t *testing.T, tier, etag string) {
	p.started, p.second = make(chan struct{}), make(chan struct{})
	p.writer = newParallelWriterID(t, headTransport(func(r *http.Request) (*http.Response, error) {
		if r.Method == http.MethodGet {
			w := httptest.NewRecorder()
			w.WriteString("abc")
			return w.Result(), nil
		}
		if strings.HasSuffix(r.URL.Path, "objects:resolve") {
			return (seedScaleTransport{}).RoundTrip(r)
		}
		if !strings.HasSuffix(r.URL.Path, "objects:head") {
			return nil, fmt.Errorf("unexpected request %s", r.Method)
		}
		defer r.Body.Close()
		var body struct{ Keys []string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		if len(body.Keys) == 3 {
			close(p.second)
			select {
			case <-p.started:
			case <-time.After(5 * time.Second):
				return nil, fmt.Errorf("first window did not start")
			}
		}
		var objects []map[string]any
		for _, k := range body.Keys {
			d, err := p.fakeIssuer.StoredObjectDigest(r.Context(), k)
			if err != nil {
				return nil, err
			}
			objects = append(objects, map[string]any{"key": k, "size": d.Size, "etag": etag})
		}
		w := httptest.NewRecorder()
		w.Header().Set("Date", time.Now().UTC().Format(http.TimeFormat))
		if err := json.NewEncoder(w).Encode(map[string]any{"objects": objects}); err != nil {
			return nil, err
		}
		return w.Result(), nil
	}), brokeredIssuedID)
	if tier == "" {
		return
	}
	if err := p.writer.EnableDigests(tier, ""); err != nil {
		t.Fatal(err)
	}
}
func TestRecoveryTornJournal(t *testing.T) {
	for _, mode := range []string{"seed", "streaming", "inmemory", "takeover"} {
		t.Run(mode, func(t *testing.T) {
			seed := mode == "seed" || mode == "takeover"
			if mode == "inmemory" {
				t.Setenv("BREEZE_BACKUP_FILE_PASS", mode)
			}
			m, base, root := checkpointManager(t)
			p := &recoverySession{checkpointSession: base}
			m.config.Provider = p
			config := m.config.Seed
			if !seed || mode == "takeover" {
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
			if (mode == "seed" || mode == "inmemory") && at >= 0 {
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
			if mode == "inmemory" {
				for _, entry := range strings.Split(string(raw[:at]), "\n") {
					var f SnapshotFile
					if json.Unmarshal([]byte(entry), &f) == nil && f.SourcePath != "" {
						changed := time.Unix(12345678, 0)
						if err := os.Chtimes(f.SourcePath, changed, changed); err != nil {
							t.Fatal(err)
						}
					}
				}
			}
			tier, etag, method := "", "", "SHA-256 read-back"
			if seed {
				tier = "B"
				m.config.Seed = config
			}
			if mode == "seed" {
				etag = "900150983cd24fb0d6963f7d28e17f72"
				method = "MD5 ETag"
			}
			p.resumeWriter(t, tier, etag)
			p.fail = false
			p.puts.Store(0)
			job, err := m.RunBackupContext(t.Context(), nil)
			if !strings.Contains(warning.String(), `"verificationRecordsDropped":0`) {
				t.Error("expected zero discarded proofs")
			}
			if !strings.Contains(logs.String(), `"filesUploaded":0`) || !strings.Contains(logs.String(), fmt.Sprintf(`"withoutJournalRecord":%d`, 403-bytes.Count(raw[:at], []byte(`"sourcePath"`)))) {
				t.Error("incorrect recovery counts")
			}
			if strings.Count(logs.String(), `"recoveredFiles":403`) != 1 || (mode == "streaming" && !strings.Contains(logs.String(), `"withoutJournalRecord":403`)) || !strings.Contains(logs.String(), fmt.Sprintf(`"%s":403`, method)) {
				t.Error("missing recovery summary", logs.String()[:min(1000, logs.Len())])
			}
			if err == nil && seed && (job.SeedResult.FilesCovered != 403 || job.ErrorCount != 0 || job.SeedResult.OutstandingFiles != 0) {
				t.Errorf("coverage %d errors %d outstanding %d", job.SeedResult.FilesCovered, job.ErrorCount, job.SeedResult.OutstandingFiles)
			}
			if err != nil || job.Snapshot == nil || job.FilesBackedUp != 403 || job.BytesBackedUp != 1209 || job.Snapshot.Size != 1209 || p.puts.Load() != 0 || fmt.Sprint(p.windows) != "[400 3]" {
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
		if d.file.sourcePath != fmt.Sprintf("%08d", i+1) {
			return fmt.Errorf("unexpected window or order at %d", i)
		}
		i++
		return nil
	})
	if err != nil || i != n || !s.sorted.Spilled() || fmt.Sprint(p.windows) != "[400]" {
		t.Fatal(i, err, len(p.windows))
	}
}

func TestRecoveryScope(t *testing.T) {
	const recorded = 800
	for _, tc := range []struct {
		name       string
		old        bool
		hits, want int
	}{
		{"old", true, 0, recorded},
		{"empty tail", false, 0, recorded + 400},
		{"full tail", false, 400, recorded + journalSyncRecords + uploadConcurrency*uploadWindowPerWorker + recoveryWindowSize},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := &recoverySession{old: tc.old, hits: tc.hits}
			dir := testSpool(t)
			pass := streamPass{dir: dir, budget: 2 << 20, hash: foldedPathHash}
			s := &decisionSpool{sorted: dir.New(pass.budget, walkLess), planner: p, recoverer: p}
			defer closeDecisionTest(t, s)
			for i := range 8000 {
				name := fmt.Sprintf("%08d", i)
				d := fileDecision{kind: slotUpload, file: backupFile{snapshotPath: name, sourcePath: name, size: 1}, group: uint64(i)}
				// Interleave new files before the last journal record.
				if i < 2*recorded && i%2 == 1 {
					d.journal = &journalEntryLine{SnapshotFile: SnapshotFile{SourcePath: name}}
				}
				if err := s.add(d); err != nil {
					t.Fatal(err)
				}
			}
			if err := s.prepareClaims(t.Context(), pass); err != nil {
				t.Fatal(err)
			}
			if err := s.emit(t.Context(), func(fileDecision) error { return nil }); err != nil {
				t.Fatal(err)
			}
			n := 0
			for _, w := range p.windows {
				n += w
			}
			if n != tc.want {
				t.Errorf("checked %d keys, want %d", n, tc.want)
			}
		})
	}
}
