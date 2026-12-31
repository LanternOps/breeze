package backup

import (
	"bytes"
	"encoding/json"
	"io"
	"math/rand"
	"os"
	"testing"
	"time"
)

// Pin escaping, field order and the single trailing newline independently of
// the randomized encoder comparison. Include the split marker inside a path.
func TestManifestSinkOracle(t *testing.T) {
	snap := Snapshot{
		ID:              "x",
		Files:           []SnapshotFile{{SourcePath: "<&>\u2028,\"files\":[]"}},
		IncompleteFiles: 1,
	}
	path, err := writeSnapshotManifest(&snap)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := os.Remove(path); err != nil {
			t.Error(err)
		}
	}()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"id":"x","timestamp":"0001-01-01T00:00:00Z","files":[{"sourcePath":"\u003c\u0026\u003e\u2028,\"files\":[]","backupPath":"","size":0,"modTime":"0001-01-01T00:00:00Z"}],"size":0,"incompleteFiles":1}` + "\n"
	if string(got) != want {
		t.Fatalf("oracle wrote %q, want %q", got, want)
	}
}

// Feed the writer only the header up front. In particular the failure count
// for a partial publish and the descriptor table are not known until Finish.
func TestManifestSinkParity(t *testing.T) {
	rng := rand.New(rand.NewSource(14091))
	paths := []string{"", "<x>&\u2028\u2029", "x\x00\n\xff", `x,"files":[]`, "a/b", "q\\p", "🌍"}
	randomPath := func() string { return paths[rng.Intn(len(paths))] }
	for trial := range 10000 {
		snapshot := Snapshot{
			ID:        randomPath(),
			Timestamp: time.Unix(rng.Int63n(1<<32), rng.Int63n(1e9)).UTC(),
		}
		var got, want bytes.Buffer
		sink, err := newManifestSink(&got, &snapshot)
		if err != nil {
			t.Fatal(err)
		}
		for range 1 + rng.Intn(6) {
			f := SnapshotFile{
				SourcePath: randomPath(), OriginalPath: randomPath(), BackupPath: randomPath(),
				Size: rng.Int63n(1 << 42), ModTime: snapshot.Timestamp,
				Volatile: rng.Intn(2) == 1,
			}
			switch rng.Intn(5) {
			case 0:
				f.Kind, f.LinkTarget = KindSymlink, randomPath()
			case 1:
				f.Kind, f.Placeholder = KindDir, true
			case 2:
				f.Owner = &FileOwner{UID: 42}
			case 3:
				f.SDIndex = 1
				snapshot.SecurityDescriptors = []string{"YWJj"}
			}
			if err := sink.Append(f); err != nil {
				t.Fatal(err)
			}
			snapshot.Files = append(snapshot.Files, f)
			snapshot.Size += f.Size
		}
		if trial%2 == 0 {
			snapshot.FormatVersion, snapshot.BaseSnapshotID = 2, randomPath()
			snapshot.BackupIdentity = randomPath()
		}
		if snapshotNeedsFidelityFormat(snapshot.Files) {
			snapshot.FormatVersion = manifestFormatFidelity
		}
		if trial%3 == 0 {
			snapshot.Junctions = []SnapshotJunction{{SourcePath: randomPath(), Target: randomPath()}}
			snapshot.IncompleteFiles, snapshot.IncompleteFilePaths = 7, []string{randomPath()}
		}
		if err := json.NewEncoder(&want).Encode(snapshot); err != nil {
			t.Fatal(err)
		}
		if err := sink.Finish(&snapshot); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got.Bytes(), want.Bytes()) {
			t.Fatalf("trial %d: wrote %q, want %q", trial, got.Bytes(), want.Bytes())
		}
		spilled := trial%2 == 1
		index := sink.index(bytes.NewReader(got.Bytes()), spilled)
		files, err := json.Marshal(snapshot.Files)
		if err != nil {
			t.Fatal(err)
		}
		var array bytes.Buffer
		if err := index.WriteJSON(&array); err != nil {
			t.Fatal(err)
		}
		if index.Spilled() != spilled || index.Len() != len(snapshot.Files) || index.EncodedLen() != int64(len(files)) || !bytes.Equal(array.Bytes(), files) {
			t.Fatalf("trial %d: index wrote %q, want %q", trial, array.Bytes(), files)
		}
	}
}

func TestManifestSinkErrors(t *testing.T) {
	snapshot := Snapshot{ID: "x"}
	var buf bytes.Buffer
	fresh := func() *manifestSink {
		buf.Reset()
		sink, err := newManifestSink(&buf, &snapshot)
		if err != nil {
			t.Fatal(err)
		}
		return sink
	}
	if err := fresh().Finish(&snapshot); err == nil {
		t.Fatal("accepted a file run with no entries")
	}
	bad := fresh()
	if err := bad.Append(SnapshotFile{ModTime: time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)}); err == nil {
		t.Fatal("accepted invalid timestamp")
	}
	if err := bad.Finish(&snapshot); err == nil {
		t.Fatal("finalized after failed append")
	}
	sink := fresh()
	if err := sink.Append(SnapshotFile{}); err != nil {
		t.Fatal(err)
	}
	if err := sink.Finish(&snapshot); err != nil {
		t.Fatal(err)
	}
	if err := sink.Append(SnapshotFile{}); err == nil {
		t.Fatal("accepted append after finish")
	}
	index := sink.index(bytes.NewReader(buf.Bytes()[:buf.Len()/2]), false)
	if err := index.WriteJSON(io.Discard); err == nil {
		t.Fatal("accepted truncated spool")
	}
}

type shortManifestWriter struct {
	bytes.Buffer
	fail bool
}

func (w *shortManifestWriter) Write(p []byte) (int, error) {
	if w.fail {
		return len(p) - 1, nil
	}
	return w.Buffer.Write(p)
}

func TestManifestSinkWriteErrors(t *testing.T) {
	for _, stage := range []string{"header", "entry", "tail"} {
		t.Run(stage, func(t *testing.T) {
			w := &shortManifestWriter{fail: stage == "header"}
			var snap Snapshot
			sink, err := newManifestSink(w, &snap)
			if err == nil {
				w.fail = stage == "entry"
				err = sink.Append(SnapshotFile{})
			}
			if err == nil {
				w.fail = stage == "tail"
				err = sink.Finish(&snap)
			}
			if err != io.ErrShortWrite {
				t.Fatalf("got %v, want short write", err)
			}
			if sink != nil {
				w.fail = false
				if err := sink.Finish(&snap); err != io.ErrShortWrite {
					t.Fatalf("lost write failure on finish: %v", err)
				}
			}
		})
	}
}
