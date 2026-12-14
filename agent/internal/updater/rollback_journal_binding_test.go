//go:build !windows

package updater

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The directive the agent verified and recorded, and the digest of its
// signed bytes. Recovery may act only on a journal written for this one.
const (
	boundDirectiveID     = "rollback-bound"
	boundDirectiveDigest = "1111111111111111111111111111111111111111111111111111111111111111"
	otherDirectiveDigest = "2222222222222222222222222222222222222222222222222222222222222222"
)

type journalFixture struct {
	root, install, outside string
	journalPath            string
	live                   map[RollbackComponent]string
}

func newJournalFixture(t *testing.T) *journalFixture {
	t.Helper()
	root := t.TempDir()
	f := &journalFixture{
		root:        root,
		install:     filepath.Join(root, "install"),
		outside:     filepath.Join(root, "outside"),
		journalPath: filepath.Join(root, "data", "agent-rollback-swap.json"),
		live:        map[RollbackComponent]string{},
	}
	for _, dir := range []string{f.install, f.outside, filepath.Dir(f.journalPath)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, component := range []RollbackComponent{RollbackComponentAgent, RollbackComponentBackup} {
		live := filepath.Join(f.install, "breeze-"+string(component))
		writeFixtureFile(t, live, "target "+string(component))
		f.live[component] = live
	}
	return f
}

func writeFixtureFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}

func readFixtureFile(t *testing.T, path string) string {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(got)
}

// binding is what the agent knows independently of the journal: the
// verified directive and the live path of each component it installs.
func (f *journalFixture) binding() RollbackJournalBinding {
	return RollbackJournalBinding{
		DirectiveID:     boundDirectiveID,
		DirectiveDigest: boundDirectiveDigest,
		ComponentPaths:  f.live,
		Components:      []RollbackComponent{RollbackComponentAgent, RollbackComponentBackup},
	}
}

// honestEntries are the entries the agent writes for the bound directive,
// with old-set backups in place beside each live file.
func (f *journalFixture) honestEntries(t *testing.T) []rollbackSwapJournalEntry {
	t.Helper()
	token := rollbackPathToken(boundDirectiveID)
	var entries []rollbackSwapJournalEntry
	for index, component := range []RollbackComponent{RollbackComponentAgent, RollbackComponentBackup} {
		live := f.live[component]
		base := filepath.Join(filepath.Dir(live), ".breeze-rollback-"+token+"-"+fmt.Sprint(index))
		writeFixtureFile(t, base+".old", "old "+string(component))
		entries = append(entries, rollbackSwapJournalEntry{Component: component, LivePath: live, BackupPath: base + ".old", NewPath: base + ".new"})
	}
	return entries
}

// journalOnDisk is the journal file as written to disk.
type journalOnDisk struct {
	SchemaVersion   int                        `json:"schemaVersion"`
	DirectiveID     string                     `json:"directiveId"`
	DirectiveDigest string                     `json:"directiveDigest,omitempty"`
	State           string                     `json:"state"`
	Next            int                        `json:"next"`
	Artifacts       []rollbackSwapJournalEntry `json:"artifacts"`
}

func (f *journalFixture) writeJournal(t *testing.T, journal journalOnDisk) {
	t.Helper()
	payload, err := json.Marshal(journal)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f.journalPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
}

func (f *journalFixture) requireSetAside(t *testing.T) {
	t.Helper()
	if _, err := os.Lstat(f.journalPath); !os.IsNotExist(err) {
		t.Fatalf("refused journal still in place (err=%v)", err)
	}
	matches, err := filepath.Glob(f.journalPath + ".rejected-*")
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 1 {
		t.Fatalf("refused journal not kept aside for review: %v", matches)
	}
}

func boundJournal(state string, entries []rollbackSwapJournalEntry) journalOnDisk {
	return journalOnDisk{SchemaVersion: 1, DirectiveID: boundDirectiveID, DirectiveDigest: boundDirectiveDigest, State: state, Artifacts: entries}
}

// TestRollbackRecoveryRefusesJournalNotBoundToVerifiedDirective writes
// journals that do not belong to the verified directive or that name paths
// outside the agent's own components and backup location. Recovery must
// copy nothing, delete nothing and set the journal aside.
func TestRollbackRecoveryRefusesJournalNotBoundToVerifiedDirective(t *testing.T) {
	type onDisk struct {
		journal journalOnDisk
		// files that must keep their content
		keep map[string]string
		// files that must still exist
		exist []string
	}
	cases := map[string]func(t *testing.T, f *journalFixture) onDisk{
		"journal for another directive": func(t *testing.T, f *journalFixture) onDisk {
			entries := f.honestEntries(t)
			j := boundJournal("swapped", entries)
			j.DirectiveID = "rollback-other"
			return onDisk{journal: j, keep: map[string]string{f.live[RollbackComponentAgent]: "target agent"}, exist: []string{entries[0].BackupPath}}
		},
		"journal with another directive digest": func(t *testing.T, f *journalFixture) onDisk {
			entries := f.honestEntries(t)
			j := boundJournal("swapped", entries)
			j.DirectiveDigest = otherDirectiveDigest
			return onDisk{journal: j, keep: map[string]string{f.live[RollbackComponentAgent]: "target agent"}, exist: []string{entries[0].BackupPath}}
		},
		"journal without a directive digest": func(t *testing.T, f *journalFixture) onDisk {
			entries := f.honestEntries(t)
			j := boundJournal("swapped", entries)
			j.DirectiveDigest = ""
			return onDisk{journal: j, keep: map[string]string{f.live[RollbackComponentAgent]: "target agent"}, exist: []string{entries[0].BackupPath}}
		},
		"valid directive with a foreign live path": func(t *testing.T, f *journalFixture) onDisk {
			unrelated := filepath.Join(f.outside, "unrelated")
			writeFixtureFile(t, unrelated, "unrelated")
			payload := filepath.Join(f.outside, ".breeze-rollback-"+rollbackPathToken(boundDirectiveID)+"-0.old")
			writeFixtureFile(t, payload, "other bytes")
			entries := f.honestEntries(t)
			entries[0].LivePath = unrelated
			entries[0].BackupPath = payload
			entries[0].NewPath = filepath.Join(f.outside, ".breeze-rollback-"+rollbackPathToken(boundDirectiveID)+"-0.new")
			return onDisk{journal: boundJournal("swapped", entries), keep: map[string]string{unrelated: "unrelated", payload: "other bytes"}}
		},
		"backup path outside the backup location": func(t *testing.T, f *journalFixture) onDisk {
			payload := filepath.Join(f.outside, "other bytes")
			writeFixtureFile(t, payload, "other bytes")
			entries := f.honestEntries(t)
			entries[0].BackupPath = payload
			return onDisk{journal: boundJournal("swapping", entries), keep: map[string]string{f.live[RollbackComponentAgent]: "target agent", payload: "other bytes"}}
		},
		"backup path through a linked directory": func(t *testing.T, f *journalFixture) onDisk {
			linked := filepath.Join(f.root, "linked")
			if err := os.Symlink(f.outside, linked); err != nil {
				t.Fatal(err)
			}
			entries := f.honestEntries(t)
			payload := filepath.Join(f.outside, filepath.Base(entries[0].BackupPath))
			writeFixtureFile(t, payload, "other bytes")
			entries[0].BackupPath = filepath.Join(linked, filepath.Base(entries[0].BackupPath))
			return onDisk{journal: boundJournal("swapped", entries), keep: map[string]string{f.live[RollbackComponentAgent]: "target agent", payload: "other bytes"}}
		},
		"backup file that is a link": func(t *testing.T, f *journalFixture) onDisk {
			payload := filepath.Join(f.outside, "other bytes")
			writeFixtureFile(t, payload, "other bytes")
			entries := f.honestEntries(t)
			if err := os.Remove(entries[0].BackupPath); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(payload, entries[0].BackupPath); err != nil {
				t.Fatal(err)
			}
			return onDisk{journal: boundJournal("swapped", entries), keep: map[string]string{f.live[RollbackComponentAgent]: "target agent", payload: "other bytes"}, exist: []string{entries[0].BackupPath}}
		},
		"prepared journal naming a foreign file to delete": func(t *testing.T, f *journalFixture) onDisk {
			unrelated := filepath.Join(f.outside, "unrelated")
			writeFixtureFile(t, unrelated, "unrelated")
			entries := f.honestEntries(t)
			entries[0].NewPath = unrelated
			entries[1].BackupPath = filepath.Join(f.outside, "unrelated-2")
			writeFixtureFile(t, entries[1].BackupPath, "unrelated 2")
			return onDisk{journal: boundJournal("prepared", entries), keep: map[string]string{unrelated: "unrelated", entries[1].BackupPath: "unrelated 2", f.live[RollbackComponentAgent]: "target agent"}}
		},
		"committed journal naming a foreign file to delete": func(t *testing.T, f *journalFixture) onDisk {
			unrelated := filepath.Join(f.outside, "unrelated")
			writeFixtureFile(t, unrelated, "unrelated")
			entries := f.honestEntries(t)
			entries[0].BackupPath = unrelated
			return onDisk{journal: boundJournal("committed", entries), keep: map[string]string{unrelated: "unrelated"}}
		},
		"journal naming a component the directive does not cover": func(t *testing.T, f *journalFixture) onDisk {
			entries := f.honestEntries(t)
			entries[1].Component = RollbackComponentWatchdog
			return onDisk{journal: boundJournal("swapped", entries), keep: map[string]string{f.live[RollbackComponentAgent]: "target agent"}, exist: []string{entries[0].BackupPath}}
		},
	}
	for name, build := range cases {
		t.Run(name, func(t *testing.T) {
			f := newJournalFixture(t)
			p := build(t, f)
			f.writeJournal(t, p.journal)
			err := RecoverRollbackSwap(f.journalPath, f.binding())
			if err == nil {
				t.Error("recovery accepted a journal that is not bound to the verified directive")
			}
			for path, want := range p.keep {
				if got := readFixtureFile(t, path); got != want {
					t.Errorf("%s = %q after refused recovery, want %q", path, got, want)
				}
			}
			for _, path := range p.exist {
				if _, err := os.Lstat(path); err != nil {
					t.Errorf("%s was removed by a refused recovery: %v", path, err)
				}
			}
			f.requireSetAside(t)
		})
	}
}

// TestRollbackCommitRefusesJournalNotBoundToVerifiedDirective: the commit
// path deletes the backups a journal names; it gets the same checks.
func TestRollbackCommitRefusesJournalNotBoundToVerifiedDirective(t *testing.T) {
	f := newJournalFixture(t)
	unrelated := filepath.Join(f.outside, "unrelated")
	writeFixtureFile(t, unrelated, "unrelated")
	entries := f.honestEntries(t)
	entries[0].BackupPath = unrelated
	f.writeJournal(t, boundJournal("swapped", entries))
	if err := CommitRollbackSwap(f.journalPath, f.binding()); err == nil {
		t.Error("commit accepted a journal naming a path outside the backup location")
	}
	if got := readFixtureFile(t, unrelated); got != "unrelated" {
		t.Fatalf("unrelated = %q after refused commit", got)
	}
	f.requireSetAside(t)
}

// TestRollbackRecoveryActsOnJournalTheAgentWroteForTheVerifiedDirective:
// the agent's own journal for the directive it verified still recovers the
// old set (swapping, swapped and prepared) and still commits.
func TestRollbackRecoveryActsOnJournalTheAgentWroteForTheVerifiedDirective(t *testing.T) {
	for _, state := range []string{"prepared", "swapping", "swapped"} {
		t.Run("recover "+state, func(t *testing.T) {
			f := newJournalFixture(t)
			f.writeJournal(t, boundJournal(state, f.honestEntries(t)))
			if err := RecoverRollbackSwap(f.journalPath, f.binding()); err != nil {
				t.Fatalf("recover: %v", err)
			}
			for component, live := range f.live {
				if got := readFixtureFile(t, live); got != "old "+string(component) {
					t.Errorf("%s = %q after recovery, want the old set", component, got)
				}
			}
			if _, err := os.Lstat(f.journalPath); !os.IsNotExist(err) {
				t.Fatalf("journal retained after recovery: %v", err)
			}
		})
	}
	t.Run("swap then recover through the public API", func(t *testing.T) {
		f := newJournalFixture(t)
		set := RollbackSwapSet{DirectiveID: boundDirectiveID, DirectiveDigest: boundDirectiveDigest, JournalPath: f.journalPath}
		// In the directive's signed order, as the agent swaps them.
		for _, component := range f.binding().Components {
			live := f.live[component]
			writeFixtureFile(t, live, "old "+string(component))
			staged := filepath.Join(f.outside, string(component)+".staged")
			writeFixtureFile(t, staged, "target "+string(component))
			set.Artifacts = append(set.Artifacts, RollbackSwapArtifact{Component: component, StagedPath: staged, LivePath: live})
		}
		if err := SwapRollbackArtifactsRetainingJournal(set); err != nil {
			t.Fatal(err)
		}
		if err := RecoverRollbackSwap(f.journalPath, f.binding()); err != nil {
			t.Fatalf("recover the agent's own journal: %v", err)
		}
		for component, live := range f.live {
			if got := readFixtureFile(t, live); got != "old "+string(component) {
				t.Errorf("%s = %q after recovery, want the old set", component, got)
			}
		}
		entries, _ := os.ReadDir(f.install)
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".breeze-rollback-") {
				t.Errorf("recovery material %s left behind", e.Name())
			}
		}
	})
}
