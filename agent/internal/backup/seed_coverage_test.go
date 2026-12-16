package backup

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"slices"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func TestSeedCoverage(t *testing.T) {
	dir := testSpoolAt(t, filepath.Join(t.TempDir(), "spool"))
	root := t.TempDir()
	single := createTempFile(t, root, "single", "ok")
	present := createTempFile(t, root, "present", "large")
	createTempFile(t, root, "missing", "m")
	m := NewBackupManager(BackupConfig{Paths: []string{root, single}})
	state := filepath.Join(t.TempDir(), "state")
	for _, tiny := range []bool{false, true} {
		opts := baseSpoolOptions{dir: dir, budget: 128}
		if tiny {
			opts.hash = func(s string) uint64 { return foldedPathHash(s) & 3 }
		}
		p := newMockProvider()
		snapshot := &Snapshot{ID: "base", BackupIdentity: "mine"}
		// Simulate the inverse VSS mapping portably. Only the shadow tree
		// exists, while the base records the stable live names.
		live := filepath.Join(t.TempDir(), "live")
		for i, key := range []string{filepath.Join(live, filepath.Base(single)), filepath.Join(live, filepath.Base(present)), filepath.Join(live, "present"), filepath.Join(live, "Missing"), "path_0/missing", "other"} {
			snapshot.Files = append(snapshot.Files, SnapshotFile{SourcePath: "old-shadow", OriginalPath: key, BackupPath: fmt.Sprintf("obj%d", i)})
		}
		storeManifest(t, p, snapshot)
		att := attestationOfStored(t, p, snapshot.ID)
		m.config.BaseSnapshotID, m.config.BaseAttestation = &snapshot.ID, att
		base, why, err := opts.server(t.Context(), p, snapshot.ID, "mine", att)
		if err != nil || base == nil {
			t.Fatalf("opening base: %v %s", err, why)
		}
		stream := &streamRun{workspace: &fileSpool{Dir: dir}, budget: 128, base: base}
		block := &SeedBlock{BaseSnapshotID: &snapshot.ID, BaseManifestSHA256: &att.ManifestSHA256}
		coverage, err := m.seedBaseCoverage(t.Context(), block, stream)
		if err != nil {
			t.Fatal(err)
		}
		wrong := "wrong"
		block.BaseManifestSHA256 = &wrong
		if _, err := m.seedBaseCoverage(t.Context(), block, stream); err == nil {
			t.Fatal("accepted another digest")
		}
		var pending []string
		err = m.collectInventory(&inventoryRequest{ctx: t.Context(), stateDir: state, layout: "L", filter: "F", shadows: map[string]string{live: root},
			coverage: coverage, visit: func(r seedinventory.Record) error { pending = append(pending, r.Path); return nil }})
		if closeErr := base.Close(); closeErr != nil {
			t.Fatal(closeErr)
		}
		if err != nil || !slices.Equal(pending, []string{"path_0/missing"}) {
			t.Fatalf("tiny=%v pending=%v err=%v", tiny, pending, err)
		}
	}
}

func TestSeedCoverageBounded(t *testing.T) {
	const n = 20000
	dir := testSpoolAt(t, filepath.Join(t.TempDir(), "spool"))
	b := baseSpoolOptions{dir: dir, budget: 64 << 10}.builder()
	for i := 0; i < n; i += 2 {
		b.keep(&SnapshotFile{SourcePath: fmt.Sprint(i)})
	}
	base, _, err := b.finish(&Snapshot{ID: "base"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := base.Close(); err != nil {
			t.Error(err)
		}
	}()
	done := make([]byte, n/8)
	err = seedCoverage(t.Context(), dir, 32<<10, base)(done, func(add func(string, int) error) error {
		for i := range n {
			if err := add(fmt.Sprint(n-1-i), i); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for i, bits := range done {
		if bits != 0xaa {
			t.Fatalf("byte %d = %x", i, bits)
		}
	}
	// The tiny budget forces disk runs. Reject a path map even if it fits this fixture.
	file, err := parser.ParseFile(token.NewFileSet(), "seed_coverage.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	ast.Inspect(file, func(node ast.Node) bool {
		if _, ok := node.(*ast.MapType); ok {
			t.Error("coverage must not allocate a map")
		}
		return true
	})
}
