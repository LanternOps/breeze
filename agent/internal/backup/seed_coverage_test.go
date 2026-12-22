package backup

import (
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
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
	// Observe only coverage writes, independently of any base spills.
	path := filepath.Join(t.TempDir(), "coverage")
	coverageDir := testSpoolAt(t, path)
	done := make([]byte, n/8)
	err = seedCoverage(t.Context(), coverageDir, 32<<10, base)(done, func(add func(string, int) error) error {
		for i := range n {
			// 400 short keys fit in 32 KiB but exceed the join share.
			if i == 400 {
				runs, err := filepath.Glob(filepath.Join(path, ".breeze-run-*"))
				if err != nil {
					return err
				}
				if len(runs) == 0 {
					return errors.New("coverage did not spill within its budget share")
				}
				info, err := os.Stat(runs[0])
				if err != nil {
					return err
				}
				if info.Size() == 0 {
					return errors.New("coverage spill is empty")
				}
			}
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
	check := func(node ast.Node, scan bool) {
		ast.Inspect(node, func(node ast.Node) bool {
			switch n := node.(type) {
			case *ast.MapType:
				t.Error("coverage must not allocate a map")
			case *ast.CallExpr:
				// The only retained scan state is one flag per root.
				if id, ok := n.Fun.(*ast.Ident); scan && ok && (id.Name == "append" || id.Name == "make") && types.ExprString(n) != "make([]bool, len(s.Roots))" {
					t.Errorf("unexpected collection in scan: %s", types.ExprString(n))
				}
			}
			return true
		})
	}
	check(file, false)
	scan, err := parser.ParseFile(token.NewFileSet(), "seedinventory/sort.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	found := 0
	for _, d := range scan.Decls {
		fn, ok := d.(*ast.FuncDecl)
		if !ok {
			continue
		}
		switch fn.Name.Name {
		case "scanKeys", "scanRecords":
			found++
			check(fn, true)
		}
	}
	if found != 2 {
		t.Fatal("missing inventory scan functions")
	}
}

func TestSeedCoverageProjection(t *testing.T) {
	forceSplitVolumes(t)
	const rows = 2
	regular := projectWorkspaceSpool(rows, 0, 0)
	for _, tc := range []struct {
		seed  bool
		extra uint64
		full  bool
	}{
		{false, 0, false}, {true, rows*(128+12) - 1, true}, {true, rows * (128 + 12), false},
	} {
		cfg := BackupConfig{Provider: newMockProvider(), Paths: []string{"a", "b"}, StagingDir: t.TempDir()}
		if tc.seed {
			cfg.Seed = &SeedConfig{Block: &SeedBlock{}}
		}
		run := streamRun{workspace: &fileSpool{path: t.TempDir(), free: func(path string) (uint64, uint64, error) {
			if path == os.TempDir() {
				return rows * 600, 0, nil
			}
			return regular + tc.extra, 0, nil
		}}}
		err := run.prepare(t.Context(), NewBackupManager(cfg), nil)
		if errors.Is(err, extsort.ErrDiskFull) != tc.full || err != nil && !tc.full {
			t.Errorf("%+v: %v", tc, err)
		}
	}
}
