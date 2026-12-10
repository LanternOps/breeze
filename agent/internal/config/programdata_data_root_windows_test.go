//go:build windows

package config

import (
	"os"
	"path/filepath"
	"testing"
)

// TestResetProgramDataTreeSetsAsideForeignDataRootEntries: in the data
// folder, an entry another account controls (here: one whose DACL denies the
// agent, which the agent never writes) is moved to <data>.untrusted-<time>
// rather than re-owned and kept, while the agent's own file stays.
func TestResetProgramDataTreeSetsAsideForeignDataRootEntries(t *testing.T) {
	root := hardenedTestRoot(t)
	data := filepath.Join(root, "data")
	if err := createProgramDataDir(data); err != nil {
		t.Fatal(err)
	}
	orig := programDataSetAsideRootFn
	programDataSetAsideRootFn = func() string { return data }
	t.Cleanup(func() { programDataSetAsideRootFn = orig })

	own := filepath.Join(data, "desktop-fence-state.json")
	if err := os.WriteFile(own, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	written := filepath.Join(data, "agent-rollback-swap.json")
	if err := os.WriteFile(written, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	lockOutAgent(t, root, written)

	if _, err := resetProgramDataTreeContents(data, false); err != nil {
		t.Fatalf("reset: %v", err)
	}
	if _, err := os.Lstat(written); !os.IsNotExist(err) {
		t.Fatalf("a foreign entry stayed in the data folder (err=%v)", err)
	}
	matches, err := filepath.Glob(filepath.Join(root, "data.untrusted-*", "agent-rollback-swap.json"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("the foreign entry was not kept aside: %v %v", matches, err)
	}
	if _, err := os.Stat(own); err != nil {
		t.Fatalf("the agent's own file was moved: %v", err)
	}
}

// TestDataRootAsideKeepsItsDestinationAfterAClockStepBack: when the clock has
// stepped back, the folder made for this pass sorts before earlier set-aside
// folders. Pruning never removes it, and an entry is moved into it rather
// than silently left in the data folder.
func TestDataRootAsideKeepsItsDestinationAfterAClockStepBack(t *testing.T) {
	root := hardenedTestRoot(t)
	data := filepath.Join(root, "data")
	if err := createProgramDataDir(data); err != nil {
		t.Fatal(err)
	}
	for _, at := range []string{"20990101T000000.000000000Z", "20990102T000000.000000000Z", "20990103T000000.000000000Z"} {
		if err := createMainAgentDirectory(data+dataRootAsideInfix+at, windowsProgramDataDirCreateSDDL); err != nil {
			t.Fatal(err)
		}
	}
	name := "agent-rollback-swap.json"
	if err := os.WriteFile(filepath.Join(data, name), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}

	a := dataRootAside{dir: data}
	if err := a.move(name, "S-1-5-21-1-2-3-1001"); err != nil {
		t.Fatalf("move: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(data, name)); !os.IsNotExist(err) {
		t.Fatalf("entry left in the data folder (err=%v)", err)
	}
	if _, err := os.Lstat(filepath.Join(a.to, name)); err != nil {
		t.Fatalf("entry not in this pass's set-aside folder %s: %v", a.to, err)
	}
}

// TestResetProgramDataTreeSetsAsideRollbackRecordsTogether: when one rollback
// record is set aside (here the journal, whose access list denies the
// agent), the note goes with it. A state that passed its own check stays: it
// holds the outcomes still to send and the records of earlier rollbacks.
func TestResetProgramDataTreeSetsAsideRollbackRecordsTogether(t *testing.T) {
	root := hardenedTestRoot(t)
	data := filepath.Join(root, "data")
	if err := createProgramDataDir(data); err != nil {
		t.Fatal(err)
	}
	orig := programDataSetAsideRootFn
	programDataSetAsideRootFn = func() string { return data }
	t.Cleanup(func() { programDataSetAsideRootFn = orig })

	names := []string{"agent-rollback-state.json", "agent-rollback-begun.json", "agent-rollback-swap.json"}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(data, name), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	lockOutAgent(t, root, filepath.Join(data, "agent-rollback-swap.json"))

	if _, err := resetProgramDataTreeContents(data, false); err != nil {
		t.Fatalf("reset: %v", err)
	}
	for _, name := range names[1:] {
		if _, err := os.Lstat(filepath.Join(data, name)); !os.IsNotExist(err) {
			t.Errorf("%s stayed in the data folder (err=%v)", name, err)
		}
		if matches, _ := filepath.Glob(filepath.Join(root, "data.untrusted-*", name)); len(matches) != 1 {
			t.Errorf("%s was not set aside: %v", name, matches)
		}
	}
	if _, err := os.Lstat(filepath.Join(data, names[0])); err != nil {
		t.Errorf("a state that passed its own check was set aside with its companions (err=%v)", err)
	}
}
