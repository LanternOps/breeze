package updater

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

// TestVerifyRollbackJournal runs on every platform, Windows included: the
// check the Windows detached helper depends on accepts only the agent's own
// journal for the verified directive.
func TestVerifyRollbackJournal(t *testing.T) {
	dir := t.TempDir()
	live := map[RollbackComponent]string{
		RollbackComponentAgent:  filepath.Join(dir, "breeze-agent"),
		RollbackComponentBackup: filepath.Join(dir, "breeze-backup"),
	}
	binding := RollbackJournalBinding{DirectiveID: "rollback-verify", DirectiveDigest: testRollbackDigest, ComponentPaths: live, Components: []RollbackComponent{RollbackComponentAgent, RollbackComponentBackup}}
	token := rollbackPathToken(binding.DirectiveID)
	honest := func() rollbackSwapJournal {
		j := rollbackSwapJournal{SchemaVersion: 1, DirectiveID: binding.DirectiveID, DirectiveDigest: testRollbackDigest, State: "swapped", Next: 2}
		for index, component := range []RollbackComponent{RollbackComponentAgent, RollbackComponentBackup} {
			backup, staged := rollbackRecoveryPaths(live[component], token, index)
			j.Artifacts = append(j.Artifacts, rollbackSwapJournalEntry{Component: component, LivePath: live[component], BackupPath: backup, NewPath: staged})
		}
		return j
	}
	if err := verifyRollbackJournal(honest(), binding); err != nil {
		t.Fatalf("the agent's own journal was refused: %v", err)
	}
	for name, mutate := range map[string]func(*rollbackSwapJournal){
		"another directive":     func(j *rollbackSwapJournal) { j.DirectiveID = "rollback-other" },
		"another digest":        func(j *rollbackSwapJournal) { j.DirectiveDigest = "cd" + testRollbackDigest[2:] },
		"no digest":             func(j *rollbackSwapJournal) { j.DirectiveDigest = "" },
		"unknown state":         func(j *rollbackSwapJournal) { j.State = "restore" },
		"position out of range": func(j *rollbackSwapJournal) { j.Next = 3 },
		"foreign live path":     func(j *rollbackSwapJournal) { j.Artifacts[0].LivePath = filepath.Join(dir, "other.exe") },
		"backup elsewhere":      func(j *rollbackSwapJournal) { j.Artifacts[0].BackupPath = filepath.Join(dir, "sub", "x.old") },
		"backup through parent": func(j *rollbackSwapJournal) {
			sep := string(filepath.Separator)
			j.Artifacts[0].BackupPath = dir + sep + "sub" + sep + ".." + sep + filepath.Base(j.Artifacts[0].BackupPath)
		},
		"staged copy elsewhere": func(j *rollbackSwapJournal) { j.Artifacts[1].NewPath = filepath.Join(dir, "unrelated") },
		"entries swapped":       func(j *rollbackSwapJournal) { j.Artifacts[0], j.Artifacts[1] = j.Artifacts[1], j.Artifacts[0] },
		// Every component sits in one folder, so the recovery names at each
		// position are the same whichever component the entry names.
		"components reordered, recovery names kept": func(j *rollbackSwapJournal) {
			a, b := j.Artifacts[0], j.Artifacts[1]
			j.Artifacts[0].Component, j.Artifacts[0].LivePath = b.Component, b.LivePath
			j.Artifacts[1].Component, j.Artifacts[1].LivePath = a.Component, a.LivePath
		},
		"extra component":     func(j *rollbackSwapJournal) { j.Artifacts = append(j.Artifacts, j.Artifacts[0]) },
		"missing component":   func(j *rollbackSwapJournal) { j.Artifacts = j.Artifacts[:1]; j.Next = 1 },
		"uncovered component": func(j *rollbackSwapJournal) { j.Artifacts[1].Component = RollbackComponentWatchdog },
	} {
		t.Run(name, func(t *testing.T) {
			j := honest()
			mutate(&j)
			if err := verifyRollbackJournal(j, binding); !errors.Is(err, ErrRollbackJournalRejected) {
				t.Fatalf("verify = %v, want a refusal", err)
			}
		})
	}
	if err := verifyRollbackJournal(honest(), RollbackJournalBinding{DirectiveID: binding.DirectiveID}); err == nil || errors.Is(err, ErrRollbackJournalRejected) {
		t.Fatalf("an incomplete binding must fail without refusing (setting aside) the journal, got %v", err)
	}
}

// TestBoundRollbackJournalCarriesTheDerivedPaths: a journal that matches
// only as Windows compares paths (letter case ignored) is acted on with the
// paths the agent derives, never the journal's own spelling.
func TestBoundRollbackJournalCarriesTheDerivedPaths(t *testing.T) {
	dir := t.TempDir()
	live := map[RollbackComponent]string{RollbackComponentAgent: filepath.Join(dir, "breeze-agent")}
	binding := RollbackJournalBinding{DirectiveID: "rollback-case", DirectiveDigest: testRollbackDigest, ComponentPaths: live, Components: []RollbackComponent{RollbackComponentAgent}}
	backup, staged := rollbackRecoveryPaths(live[RollbackComponentAgent], rollbackPathToken(binding.DirectiveID), 0)
	journal := rollbackSwapJournal{SchemaVersion: 1, DirectiveID: binding.DirectiveID, DirectiveDigest: testRollbackDigest, State: "swapped", Next: 1, Artifacts: []rollbackSwapJournalEntry{{
		Component:  RollbackComponentAgent,
		LivePath:   strings.ToUpper(live[RollbackComponentAgent]),
		BackupPath: strings.ToUpper(backup),
		NewPath:    strings.ToUpper(staged),
	}}}
	bound, err := bindRollbackJournal("windows", journal, binding)
	if err != nil {
		t.Fatalf("bind: %v", err)
	}
	got := bound.Artifacts[0]
	if got.LivePath != live[RollbackComponentAgent] || got.BackupPath != backup || got.NewPath != staged {
		t.Fatalf("bound journal carries the journal's spelling: %+v", got)
	}
}
