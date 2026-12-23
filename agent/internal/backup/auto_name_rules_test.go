package backup

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// The walk can spell the drive as configured and the base as the shadow
// copy did. A file that waits for its upload is then still present.
func TestAutoNameWalkEvidence(t *testing.T) {
	roots := []string{"c:/Data"}
	m := newNameMerge(t, windowsSelection(t, roots...), roots, &Snapshot{ID: "base"}, "C:/Data/deleted", "C:/Data/waiting")
	m.walked(t, walkedPath, "c:/Data/waiting")
	if _, got := m.run(t); !slices.Equal(got, []string{"old:C:/Data/waiting"}) {
		t.Errorf("files %q", got)
	}
}

// Junctions follow the same names: the current one replaces the older one,
// those in a gap or a skipped folder stay, and removed ones go.
func TestAutoNameJunctions(t *testing.T) {
	for _, skipped := range []bool{false, true} {
		t.Run(fmt.Sprintf("skipped=%t", skipped), func(t *testing.T) {
			roots := []string{"c:/Data"}
			a := windowsSelection(t, roots...)
			lookupResult(t, a, nil, false)
			link := func(p, target string) SnapshotJunction {
				return SnapshotJunction{SourcePath: filepath.FromSlash(p), Target: target}
			}
			m := newNameMerge(t, a, roots, &Snapshot{ID: "base", Junctions: []SnapshotJunction{
				link("C:/Data/Zgap/z", "kept"), link("C:/DATA/link", "old"), link("c:/DATA/gap/deep", "kept"),
				link("C:/Data/removed", "gone"), link("C:/Elsewhere/x", "not selected"),
			}}, "C:/Data/f")
			m.c.dispatch = &seedDispatch{seedAdmission: &seedAdmission{autoSlice: true}, work: t.Context()}
			m.walked(t, walkedPath, "C:/Data/f")
			for _, gap := range []string{"c:/Data/gap", "c:/DATA/zgap"} {
				if err := m.c.protectPath(filepath.FromSlash(gap), skipped); err != nil {
					t.Fatal(err)
				}
			}
			s, _ := m.run(t, link("c:/Data/link", "new"), link("c:/Data/added", "new"))
			var got []string
			for _, j := range s.Junctions {
				got = append(got, filepath.ToSlash(j.SourcePath)+">"+j.Target)
			}
			want := []string{"C:/Data/Zgap/z>kept", "c:/Data/added>new", "c:/DATA/gap/deep>kept", "c:/Data/link>new"}
			if !slices.Equal(got, want) {
				t.Errorf("junctions %q, want %q", got, want)
			}
		})
	}
}

// A backup that falls back to the ordinary pass still recognizes a folder
// that was typed in another case, on disk and in memory.
func TestAutoNameFallbackSpelling(t *testing.T) {
	for _, memory := range []bool{false, true} {
		t.Run(fmt.Sprintf("memory=%t", memory), func(t *testing.T) {
			t.Cleanup(SetUploadRetryDelaysForTest(0))
			if selectionVolume == nil {
				selectionVolume = filepath.VolumeName
				t.Cleanup(func() { selectionVolume = nil })
			}
			dir := t.TempDir()
			root, old := filepath.Join(dir, "Data"), filepath.Join(dir, "DATA")
			createTempFileIn(t, root, "same", "same")
			if _, err := os.Stat(old); os.IsNotExist(err) {
				if err := os.Symlink(root, old); err != nil {
					t.Fatal(err)
				}
			}
			w := newTrialWorld(t, root)
			var base Snapshot
			if err := json.Unmarshal(w.store.files[w.att.ManifestKey], &base); err != nil {
				t.Fatal(err)
			}
			base.BackupIdentity = strings.Replace(base.BackupIdentity, root, old, 1)
			for i, f := range base.Files {
				base.Files[i].SourcePath = strings.Replace(f.SourcePath, root, old, 1)
			}
			storeManifest(t, w.store, &base)
			w.att = attestationOfStored(t, w.store, w.base)
			for _, name := range []string{"a", "b"} {
				settledFile(t, root, name, "0123456789")
			}
			o := fuzzOpts{job: "11111111-2222-3333-4444-000000000001", auto: true, quota: -1, workers: 1, budget: 4096, planner: true, fault: &trialFault{journal: 1, memory: memory}}
			j, s, p, err := w.run(o)
			if err != nil || s == nil || p.memoryPass != memory || j.SeedDecline == nil {
				t.Fatalf("expected an ordinary retry: %+v %v", j, err)
			}
			if s.BaseSnapshotID != w.base || j.ReferencedFiles != 1 || len(s.Files) != 3 {
				t.Fatalf("base %q, reused %d of %d", s.BaseSnapshotID, j.ReferencedFiles, len(s.Files))
			}
		})
	}
}

// Only the backup that an automatic slice was dispatched with, down to the
// digest of its manifest, may serve a retry after a change of folders.
func TestAutoNameRetrySelection(t *testing.T) {
	for _, change := range []string{"", "ordinary slice", "digest", "missing digest", "other base", "no attestation"} {
		t.Run(change, func(t *testing.T) {
			id, other := "base", "other"
			sha := strings.Repeat("a", 64)
			block := &SeedBlock{AutoSlice: true, BaseSnapshotID: &id, BaseManifestSHA256: &sha}
			m := NewBackupManager(BackupConfig{Provider: newMockProvider(), AgentID: testAgentID, Paths: []string{"old"}, BaseSnapshotID: &id, BaseAttestation: &BaseAttestation{ManifestSHA256: sha}, Seed: &SeedConfig{Block: block}})
			base := &Snapshot{ID: id, BackupIdentity: m.runBackupIdentity()}
			m.config.Paths = []string{"new"}
			switch change {
			case "ordinary slice":
				block.AutoSlice = false
			case "digest":
				m.config.BaseAttestation.ManifestSHA256 = strings.Repeat("b", 64)
			case "missing digest":
				block.BaseManifestSHA256 = nil
			case "other base":
				m.config.BaseSnapshotID = &other
			case "no attestation":
				m.config.BaseAttestation = nil
			}
			if got := m.retrySelection(t.Context()).matches(base); got != (change == "") {
				t.Errorf("accepted %t", got)
			}
		})
	}
}

// A stop takes effect during the comparison, not after the last of what
// can be millions of entries.
func TestAutoNameCancelPromptly(t *testing.T) {
	const entries = 5000
	prior := &Snapshot{ID: "base", BackupIdentity: "mine"}
	for i := range entries {
		prior.Files = append(prior.Files, SnapshotFile{SourcePath: filepath.Join("DATA", fmt.Sprintf("%0100d", i)), BackupPath: fmt.Sprint(i)})
	}
	setup := func(t *testing.T) (*autoSelection, *int) {
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)
		a := windowsSelection(t, "Data")
		a.ctx = ctx
		a.stat = func(string) (os.FileInfo, error) { cancel(); return nil, os.ErrNotExist }
		compared, volume := new(int), a.volumeName
		a.volumeName = func(p string) string { *compared++; return volume(p) }
		return a, compared
	}
	t.Run("index", func(t *testing.T) {
		a, compared := setup(t)
		if idx := a.buildPreviousIndex(prior); idx != nil || *compared > 2 {
			t.Errorf("indexed %d entries, compared %d", len(idx), *compared)
		}
	})
	t.Run("base", func(t *testing.T) {
		a, compared := setup(t)
		p := newMockProvider()
		storeManifest(t, p, prior)
		opts := baseSpoolOptions{auto: a, dir: testSpool(t), budget: 1 << 20, checkpoint: true, ordinaryOrder: true}
		base, _, _ := opts.server(a.ctx, p, "base", "mine", attestationOfStored(t, p, "base"))
		if base != nil {
			closeDecisionTest(t, base)
			t.Error("cancelled comparison returned a base")
		}
		if *compared > entries/2 {
			t.Errorf("compared %d of %d entries after the stop", *compared, entries)
		}
	})
}

// An uploaded object that is missing from storage withdraws its receipt,
// also when receipt and manifest spell the drive differently. Otherwise the
// next run would trust the receipt again.
func TestAutoNameMissingObject(t *testing.T) {
	for _, drives := range [][2]string{{"C:", "c:"}, {"c:", "C:"}} {
		t.Run("receipt="+drives[0][:1], func(t *testing.T) { checkMissingObject(t, drives[0], drives[1]) })
	}
}

func checkMissingObject(t *testing.T, receiptDrive, entryDrive string) {
	t.Helper()
	file := filepath.Join(t.TempDir(), "journal")
	if err := os.WriteFile(file, corpusJournals(t, 4)["verified"], 0600); err != nil {
		t.Fatal(err)
	}
	j, _, err := openSnapshotJournalAt(testJournalPath(t, file), "corpus", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	id := j.snapshotID
	receipt := SnapshotFile{SourcePath: filepath.FromSlash(receiptDrive + "/Data/f"), BackupPath: path.Join(snapshotRootDir, id, "files", "f"), Size: 1}
	if err := j.Record(receipt); err != nil {
		t.Fatal(err)
	}
	j.Abandon()
	s, err := openFileSpool(t.TempDir(), 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, s)
	s.names = windowsSelection(t, "c:/Data")
	j, _, err = openSpoolingJournal(testJournalPath(t, file), "corpus", time.Hour, s, 0)
	if err != nil {
		t.Fatal(err)
	}
	entry := receipt
	entry.SourcePath = filepath.FromSlash(entryDrive + "/Data/f")
	var p providers.BackupProvider = newMockProvider()
	err = newResumeVerifier(j, p, id).confirmReplayFiles(nil, id, 1, func(visit func(int, SnapshotFile) error) error { return visit(0, entry) })
	if err == nil || !strings.Contains(err.Error(), "missing from storage") {
		t.Fatalf("missing object: %v", err)
	}
	j.Abandon()
	j, _, err = openSnapshotJournalAt(testJournalPath(t, file), "corpus", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	if v := j.verifications[receipt.SourcePath]; v.StoredObjectCheck != storedCheckMissing {
		t.Errorf("receipt still trusted: %+v", v)
	}
}
