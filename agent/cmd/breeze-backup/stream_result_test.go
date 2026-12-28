package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

// Go does not expose backup's _test.go entry point to package main.
// Replay the exact array bytes and counters captured while the run owned
// its workspace. The producer runs in a separate test binary.
type capturedIndex struct {
	Data  []byte
	Count int
	Size  int64
	Spill bool
}

func (i capturedIndex) Spilled() bool     { return i.Spill }
func (i capturedIndex) Len() int          { return i.Count }
func (i capturedIndex) EncodedLen() int64 { return i.Size }
func (i capturedIndex) WriteJSON(w io.Writer) error {
	if i.Spill {
		panic("read a spilled index")
	}
	_, err := w.Write(i.Data)
	return err
}

func TestStreamingRunResult(t *testing.T) {
	path := filepath.Join(t.TempDir(), "pairs.json")
	cmd := exec.CommandContext(t.Context(), "go",
		"test", "-count=1", "-run=^TestStreamWholeRun$", "../../internal/backup", "-args", "-run-index="+path)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("producing comparison records: %v\n%s", err, output)
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := f.Close(); err != nil {
			t.Error(err)
		}
	}()
	d := json.NewDecoder(f)
	n, spills, disk := 0, 0, 0
	for d.More() {
		var pair struct {
			Name           string
			Oracle, Stream json.RawMessage
			Failure        string
			Index          capturedIndex
		}
		if err := d.Decode(&pair); err != nil {
			t.Fatal(err)
		}
		decode := func(raw []byte) *backup.BackupJob {
			var j backup.BackupJob
			// The concrete Go error encodes as {} and cannot be unmarshaled
			// into an error interface. Restore its presence after decoding.
			wire := struct {
				*backup.BackupJob
				Error json.RawMessage `json:"error"`
			}{BackupJob: &j}
			if err := json.Unmarshal(raw, &wire); err != nil {
				t.Fatal(err)
			}
			if wire.Error != nil {
				j.Error = errors.New(pair.Failure)
			}
			return &j
		}
		var failure error
		if pair.Failure != "" {
			failure = errors.New(pair.Failure)
		}
		b := runBuilder{commandID: "run"}
		oracle, stream := decode(pair.Oracle), decode(pair.Stream)
		// The run's workspace goes away between consuming the index and
		// scheduling vault sync. Invalidate the captured bytes at that point.
		var got backupipc.BackupCommandResult
		synctest.Test(t, func(t *testing.T) {
			completion := runCompletion{builder: b}
			idx := pair.Index
			completion.consume(stream, failure, &idx)
			idx.Data = nil
			started := make(chan string, 2)
			got = completion.finish(stream, failure, func(id string) { started <- id }).result
			synctest.Wait()
			if got.Success && stream.Snapshot != nil && stream.Snapshot.ID != "" {
				if len(started) != 1 || <-started != stream.Snapshot.ID {
					t.Fatalf("%s: expected one vault sync with the snapshot ID", pair.Name)
				}
			} else if len(started) != 0 {
				t.Fatalf("%s: unexpected vault sync", pair.Name)
			}
		})
		want := b.finishBackupRun(oracle, failure, nil).result
		// An invalid Unix byte was written as a JSON escape by the oracle.
		// Decoding it into a Go string and marshalling again emits literal
		// U+FFFD instead. Preserve the original wire array in that case.
		if oracle.Snapshot != nil && strings.Contains(string(pair.Oracle), `\ufffd`) {
			var original struct {
				Snapshot struct{ Files json.RawMessage }
			}
			if err := json.Unmarshal(pair.Oracle, &original); err != nil {
				t.Fatal(err)
			}
			encoded, err := json.Marshal(oracle.Snapshot.Files)
			if err != nil {
				t.Fatal(err)
			}
			want.Stdout = strings.Replace(want.Stdout, `"files":`+string(encoded), `"files":`+string(original.Snapshot.Files), 1)
		}
		if strings.HasPrefix(pair.Failure, "disk_full: ") {
			disk++
			if got.Stderr != pair.Failure {
				t.Fatalf("%s lost disk diagnostic", pair.Name)
			}
		}
		if pair.Index.Spill && stream.Snapshot != nil {
			spills++
			var doc struct {
				Snapshot map[string]json.RawMessage
				Warning  string
			}
			if err := json.Unmarshal([]byte(got.Stdout), &doc); err != nil {
				t.Fatal(err)
			}
			if doc.Snapshot == nil || doc.Snapshot["files"] != nil || !strings.Contains(doc.Warning, fmt.Sprintf("snapshot file index not sent with the result (%d entries)", oracle.FilesBackedUp)) {
				t.Fatalf("%s lost drop note", pair.Name)
			}
			// Compare the spilled result to the same H0 policy applied to
			// the oracle, and the exact array to its ordinary result.
			idx := pair.Index
			idx.Spill = false
			if b.buildBackupRunResult(stream, failure, idx).result != want {
				t.Fatalf("%s file array mismatch", pair.Name)
			}
			want = b.buildBackupRunResult(oracle, failure, capturedIndex{Count: oracle.FilesBackedUp, Spill: true}).result
		}
		if got != want {
			t.Fatalf("%s: H0 result mismatch", pair.Name)
		}
		n++
	}
	if n < 200 || spills == 0 || disk == 0 {
		t.Fatalf("incomplete comparison: %d runs, %d spills, %d disk errors", n, spills, disk)
	}
	t.Logf("%d comparisons, %d spills, %d disk errors", n, spills, disk)
}

// Characterize the dispatch boundary, including the built result retained
// for IPC sizing and the no-job error returned before a run starts.
func TestBackupCommandDelivery(t *testing.T) {
	src := filepath.Join(t.TempDir(), "sample")
	if err := os.WriteFile(src, []byte("file"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		paths   []string
		failure string
	}{
		{"success", []string{src}, ""},
		{"no paths", nil, "backup paths are required"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mgr := backup.NewBackupManager(backup.BackupConfig{
				Provider:   providers.NewLocalProvider(filepath.Join(t.TempDir(), "store")),
				Paths:      tc.paths,
				StagingDir: t.TempDir(),
			})
			delivery := new(runDelivery)
			ctx := context.WithValue(t.Context(), runResultKey{}, delivery)
			req := backupipc.BackupCommandRequest{CommandID: "fixture"}
			got := runBackupRunCommand(ctx, req, mgr, nil, nil)
			if got.CommandID != "fixture" || got.Success != (tc.failure == "") || got.Stderr != tc.failure ||
				delivery.built == nil || delivery.built.result != got || delivery.built.stdoutBytes != int64(len(got.Stdout)) {
				t.Fatalf("unexpected delivery: %+v, built %+v", got, delivery.built)
			}
			if !got.Success {
				if got.Stdout != "" {
					t.Fatalf("unexpected job: %q", got.Stdout)
				}
				return
			}
			var job backup.BackupJob
			if err := json.Unmarshal([]byte(got.Stdout), &job); err != nil {
				t.Fatal(err)
			}
			if job.Snapshot == nil || len(job.Snapshot.Files) != 1 || job.Snapshot.Files[0].SourcePath != src {
				t.Fatalf("missing source in %s", got.Stdout)
			}
		})
	}
}

// Supply the same one-byte sort budget as TestStreamWholeRun without
// exporting the backup package's private context key to production callers.
type spillContext struct{ context.Context }

func (c spillContext) Value(key any) any {
	if fmt.Sprintf("%T", key) == "backup.spillBudgetKey" {
		return 1
	}
	return c.Context.Value(key)
}

type commandStore struct {
	*sessionIDProvider
	fail  bool
	syncs int
}

func (p *commandStore) UploadWithDigest(ctx context.Context, src, key string) (providers.UploadDigest, error) {
	if p.fail && strings.HasSuffix(key, "/manifest.json") {
		return providers.UploadDigest{}, errors.New("publish refused")
	}
	return p.LocalProvider.UploadWithDigest(ctx, src, key)
}

func (p *commandStore) Download(key, dst string) error {
	// Only vault sync reads the published manifest on this fresh run.
	if key == "snapshots/"+p.id+"/manifest.json" {
		p.syncs++
	}
	return p.LocalProvider.Download(key, dst)
}

func TestBackupCommandSpilledDelivery(t *testing.T) {
	defer backup.SetUploadRetryDelaysForTest(0)()
	root := t.TempDir()
	for name, data := range map[string]string{"a": "one", "b": "four"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	req := backupipc.BackupCommandRequest{CommandID: "spill"}
	run := func(mode string, fail bool) (built builtRunResult, manifest []byte) {
		t.Setenv("BREEZE_BACKUP_FILE_PASS", mode)
		synctest.Test(t, func(t *testing.T) {
			dir := privateStoreTempDir(t)
			p := &commandStore{sessionIDProvider: &sessionIDProvider{LocalProvider: providers.NewLocalProvider(dir), id: wiringIssuedSnapshotID}, fail: fail}
			mgr := backup.NewBackupManager(backup.BackupConfig{Provider: p, Paths: []string{root}, StagingDir: t.TempDir()})
			vault, err := backup.NewVaultManager(backup.VaultConfig{VaultPath: privateStoreTempDir(t)}, p)
			if err != nil {
				t.Fatal(err)
			}
			state := &vaultManagerRef{}
			state.Set(vault)
			delivery := new(runDelivery)
			ctx := context.WithValue(spillContext{t.Context()}, runResultKey{}, delivery)
			result := runBackupRunCommand(ctx, req, mgr, state, nil)
			synctest.Wait()
			if delivery.built == nil || delivery.built.result != result {
				t.Fatal("IPC result differs from command result")
			}
			built = *delivery.built
			if fail {
				if result.Success || !strings.Contains(result.Stderr, "publish refused") || p.syncs != 0 {
					t.Fatalf("failure: %+v, syncs %d", result, p.syncs)
				}
				return
			}
			if !result.Success || p.syncs != 1 {
				t.Fatalf("success: %+v, syncs %d", result, p.syncs)
			}
			manifest, err = os.ReadFile(filepath.Join(dir, "snapshots", p.id, "manifest.json"))
			if err != nil {
				t.Fatal(err)
			}
		})
		return
	}
	memory, original := run("inmemory", false)
	got, published := run("", false)
	run("", true)
	if len(original) == 0 || !bytes.Equal(original, published) {
		t.Fatalf("manifest differs: %s vs %s", original, published)
	}
	var oracle backup.BackupJob
	if err := json.Unmarshal([]byte(memory.result.Stdout), &oracle); err != nil {
		t.Fatal(err)
	}
	if oracle.Snapshot == nil || len(oracle.Snapshot.Files) != 2 || oracle.FilesBackedUp != 2 || oracle.BytesBackedUp != 7 || oracle.Snapshot.Size != 7 {
		t.Fatal(memory.result.Stdout)
	}
	var doc struct {
		ID       string
		Warning  string
		Snapshot map[string]json.RawMessage
	}
	if err := json.Unmarshal([]byte(got.result.Stdout), &doc); err != nil {
		t.Fatal(err)
	}
	const warning = "bounded: snapshot file index not sent with the result (2 entries): the result exceeded the in-memory file list bound; the server reads it from the snapshot manifest"
	if doc.Snapshot == nil || doc.Snapshot["files"] != nil || doc.Warning != warning {
		t.Errorf("unexpected spill wire result: %s", got.result.Stdout)
	}
	// Apply the identical spill bound to the in-memory job. Only the random
	// job ID varies between bubbles. Compare the complete delivered result.
	oracle.ID = doc.ID
	want := (runBuilder{commandID: req.CommandID}).buildBackupRunResult(&oracle, nil, capturedIndex{Count: len(oracle.Snapshot.Files), Spill: true})
	if got != want {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
}
