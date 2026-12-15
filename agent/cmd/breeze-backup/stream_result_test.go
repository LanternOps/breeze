package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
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
		got := b.buildBackupRunResult(stream, failure, pair.Index).result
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
