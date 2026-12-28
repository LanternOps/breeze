package bmr

import (
	"encoding/json"
	"testing"
)

// #7325: a manifest written by an agent that captures junctions carries them
// in a top-level "junctions" array, never in "files". This reader must read
// "files" exactly as before (no extra entries, no entry of a kind it cannot
// recreate, no decode error) and, since #13338, decode the junctions into
// their own list for the junction pass (junctions.go).
func TestSnapshotManifest_JunctionsArrayKeptOutOfFiles(t *testing.T) {
	data := []byte(`{
		"id": "s1",
		"files": [
			{"sourcePath": "C:\\Users\\a\\a.txt", "backupPath": "snapshots/s1/files/a", "size": 1},
			{"sourcePath": "C:\\Users\\a\\Documents", "backupPath": "", "kind": "dir"}
		],
		"junctions": [
			{"sourcePath": "C:\\Users\\a\\Documents\\My Music", "target": "C:\\Users\\a\\Music", "modTime": "2026-10-01T00:00:00Z", "winAttrs": 6}
		],
		"size": 1
	}`)
	var m snapshotManifest
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(m.Files) != 2 {
		t.Fatalf("files = %+v, want the two file entries only", m.Files)
	}
	if len(m.Junctions) != 1 || m.Junctions[0].Target != `C:\Users\a\Music` ||
		m.Junctions[0].restorePath() != `C:\Users\a\Documents\My Music` || m.Junctions[0].WinAttrs != 6 {
		t.Fatalf("junctions = %+v, want the one junction decoded", m.Junctions)
	}
	for _, f := range m.Files {
		if f.Kind != "" && f.Kind != "dir" && f.Kind != "symlink" {
			t.Fatalf("unexpected kind %q", f.Kind)
		}
	}
}
