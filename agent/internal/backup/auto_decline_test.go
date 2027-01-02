package backup

import (
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestAutoSliceDecline(t *testing.T) {
	for _, mode := range []string{"inmemory", "work space", "permissions", "journal directory", "attestation", "all deleted", "work full", "checkpoint full", "work inaccessible", "checkpoint inaccessible", "projected cap", "missing base", "digest support"} {
		t.Run(mode, func(t *testing.T) {
			s := newSeriesServer(t, 1)
			autoTrial(t, s)
			if mode != "all deleted" {
				settledFile(t, s.root, "new", "abc")
			}
			issuer := newFakeIssuer(brokeredIssuedID)
			issuer.backing = s.store
			issuer.resume = func(string) (providers.ResumeMode, error) { return providers.ResumeWrite, nil }
			p := &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: issuer, t: t, identity: "series-store", single: "A"}}
			m := seedFixtureManager(p, s.root, s.stage, "job")
			m.config.BaseSnapshotID, m.config.BaseAttestation = &s.base, s.att
			m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &s.next}
			injected, expectFault := false, false
			switch mode {
			case "inmemory":
				t.Setenv("BREEZE_BACKUP_FILE_PASS", "inmemory")
			case "work space":
				old := fileSpoolFreeSpace
				t.Cleanup(func() { fileSpoolFreeSpace = old })
				fileSpoolFreeSpace = func(string) (uint64, uint64, error) { return 1024, 100 << 30, nil }
			case "permissions":
				if runtime.GOOS == "windows" {
					t.Skip("POSIX permissions")
				}
				if err := os.Chmod(s.stage, 0777); err != nil {
					t.Fatal(err)
				}
			case "journal directory":
				name := journalFileName(journalIdentity(m.config.Provider, m.config.Paths))
				if err := os.Mkdir(filepath.Join(s.stage, name), 0700); err != nil {
					t.Fatal(err)
				}
				createTempFile(t, filepath.Join(s.stage, name), "keep", "content")
			case "attestation":
				s.att.ManifestSHA256 = strings.Repeat("0", 64)
			case "all deleted":
				if err := os.Remove(filepath.Join(s.root, "f000")); err != nil {
					t.Fatal(err)
				}
			case "work full", "work inaccessible":
				expectFault = true
				old := fileSpoolFreeSpace
				t.Cleanup(func() { fileSpoolFreeSpace = old })
				fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
					if p.puts.Load() > 0 && !injected {
						injected = true
						if mode == "work inaccessible" {
							return 0, 0, os.ErrPermission
						}
						return 0, 100 << 30, nil
					}
					return 90 << 30, 100 << 30, nil
				}
			case "checkpoint full", "checkpoint inaccessible":
				expectFault = true
				settledFile(t, s.root, "other", "four")
				p.limit = providers.ErrSeedObjectsLimit
				old := checkSeedSpace
				t.Cleanup(func() { checkSeedSpace = old })
				checkSeedSpace = func(dir *os.Root, need uint64) error {
					if need > 0 && p.puts.Load() > 0 {
						injected = true
						p.limit = nil
						if mode == "checkpoint inaccessible" {
							return os.ErrPermission
						}
						return extsort.ErrDiskFull
					}
					return old(dir, need)
				}
			case "missing base":
				delete(s.store.files, s.att.ManifestKey)
			case "digest support":
				p.headOnly = true
			}
			var j *BackupJob
			var err error
			if mode == "projected cap" {
				// Only the entries of a comparing part also name their root, so a
				// limit between both estimates refuses the part alone.
				files, walkErr := m.collectBackupFiles()
				if walkErr != nil {
					t.Fatal(walkErr)
				}
				var ordinary, part int64
				for _, f := range files {
					for _, seed := range []bool{false, true} {
						n, err := projectedEntryBytes(path.Join(snapshotRootDir, brokeredIssuedID), f, seed)
						if err != nil {
							t.Fatal(err)
						}
						if seed {
							part += n
						} else {
							ordinary += n
						}
					}
				}
				limits := manifestLimits{capBytes: (ordinary + part) / 2 * 10 / 11, logicalSize: func(int64) int64 { return 1 }}
				j, err = m.runWithPass(t.Context(), nil, &streamRun{result: streamResult{limits: limits}})
			} else {
				j, err = m.RunBackupContext(t.Context(), nil)
			}
			if expectFault && !injected {
				t.Error("did not reach the intended write")
			}
			reason := SeedDeclineOrdinaryRun
			if mode == "digest support" {
				reason = SeedDeclineUnsupportedDestination
			}
			if err != nil || j.SeedDecline == nil || j.SeedDeclinedReason != reason || j.SeedResult == nil || j.SeedResult.Fit || j.SeedResult.Coverage != nil {
				t.Fatalf("result %+v decline %+v err %v", j.SeedResult, j.SeedDecline, err)
			}
			if mode == "all deleted" {
				if j.Status != jobStatusSkipped || j.Snapshot != nil {
					t.Fatalf("empty selection: %+v", j)
				}
				return
			}
			got := autoManifest(t, s, j, err)
			count := 2
			if strings.HasPrefix(mode, "checkpoint ") {
				count++
			}
			if j.Status != jobStatusCompleted || got.CoverageKind != "" || len(got.Files) != count || j.ErrorCount != 0 {
				t.Fatalf("status=%s files=%v errors=%d", j.Status, autoNames(got), j.ErrorCount)
			}
			want := 1
			if mode == "attestation" || mode == "missing base" {
				want = 0
			}
			if j.ReferencedFiles != want {
				t.Errorf("references %d want %d", j.ReferencedFiles, want)
			}
		})
	}
}

// The exact size is known only after a checkpoint merge. Do not deliver
// that intermediate attempt or upload the same data file again.
func TestAutoSliceDeclineClosedManifest(t *testing.T) {
	s := newSeriesServer(t, 1)
	autoTrial(t, s)
	settledFile(t, s.root, "new1", "one")
	settledFile(t, s.root, "new2", "two")
	issuer := newFakeIssuer(brokeredIssuedID)
	issuer.backing = s.store
	issuer.resume = func(string) (providers.ResumeMode, error) { return providers.ResumeWrite, nil }
	p := &seriesWriter{checkpointSession: &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: issuer, t: t, identity: "series-store", single: "A"}}, until: time.Now().Add(24 * time.Hour)}
	p.remaining.Store(1)
	m := seedFixtureManager(p, s.root, s.stage, brokeredOtherJob)
	m.config.BaseSnapshotID, m.config.BaseAttestation = &s.base, s.att
	m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &s.next}
	var delivered, measured int
	run := &streamRun{budget: 1024, consume: func(j *BackupJob, err error, index ResultFileIndex) {
		delivered++
		if err != nil || j.SeedDecline == nil || index == nil || index.Len() != 3 {
			t.Errorf("intermediate delivery: %+v %v", j.SeedDecline, err)
		}
	}}
	run.result.limits.logicalSize = func(int64) int64 {
		measured++
		p.remaining.Store(20)
		if measured > 1 {
			return 1 << 31 // the ordinary backup fits
		}
		return (1 << 31) + 1
	}
	j, err := m.runWithPass(t.Context(), nil, run)
	got := autoManifest(t, s, j, err)
	if delivered != 1 || measured != 2 || j.SeedDecline == nil || j.SeedResult.Fit || got.CoverageKind != "" || len(got.Files) != 3 || p.puts.Load() != 2 {
		t.Fatalf("delivery %d measured %d puts %d result %+v", delivered, measured, p.puts.Load(), j.SeedResult)
	}
}

// An unchanged walk needs neither a union of two manifests nor its
// publication copy. Allow the ordinary projection plus trial records.
func TestAutoSliceUnchangedSpace(t *testing.T) {
	const n = 96
	s := newSeriesServer(t, n)
	autoTrial(t, s)
	old := fileSpoolFreeSpace
	t.Cleanup(func() { fileSpoolFreeSpace = old })
	fileSpoolFreeSpace = func(string) (uint64, uint64, error) {
		return (1 << 30) + projectStreamSpool(n, n, 2048) + n*1024, 100 << 30, nil
	}
	j, err := s.run(t, 100, "")
	if err != nil || j.SeedResult == nil || !j.SeedResult.Fit || j.ReferencedFiles != n {
		t.Fatalf("unchanged selection: %+v %v", j.SeedResult, err)
	}
}
