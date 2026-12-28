package backup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestSeedScaleIndependentManifestBudget(t *testing.T) {
	r := seedScaleResult{Files: 5_000_000, PeakHeapBytes: 2 << 30, PeakRSSBytes: 3 << 30, ManifestBytes: 1536<<20 + 1}
	if !r.withinBudget() || r.ManifestPassed {
		t.Fatalf("memory and manifest verdicts conflated: %+v", r)
	}
}

func TestSeedScalePlanReplacement(t *testing.T) {
	p := newSeedScaleProvider(t)
	defer p.Close()
	p.PrepareUploads([]providers.PlannedUpload{{}, {}})
	p.PrepareUploads([]providers.PlannedUpload{{}})
	if p.planned != 3 {
		t.Fatalf("planned across windows = %d", p.planned)
	}
}

func TestSeedScaleVariants(t *testing.T) {
	for _, pass := range []string{"", "legacy"} {
		for _, variant := range []string{"standard", "resumed", "unique-descriptor", "nearly-full-disk"} {
			if pass == "legacy" && variant == "nearly-full-disk" {
				continue
			}
			t.Run(pass+"/"+variant, func(t *testing.T) {
				t.Chdir(t.TempDir())
				t.Setenv("BREEZE_BACKUP_ACCEPTANCE_PASS", pass)
				t.Setenv("BREEZE_BACKUP_ACCEPTANCE_VARIANT", variant)
				r := measureSeedScale(t, 6, 6, 50)
				r.evaluate(t)
				data, err := json.Marshal(r)
				if err != nil {
					t.Fatal(err)
				}
				var report struct {
					Pass, Variant                                string
					Planned, Resumed, Descriptors, ResultEntries int
					DiskFull                                     bool
					AfterSnapshot                                struct{ PeakWorkspaceBytes, PeakManifestCopyBytes int64 }
					AfterResult                                  struct {
						PeakHeapBytes uint64
						Seconds       float64
						RSSPassed     bool
					}
				}
				if err := json.Unmarshal(data, &report); err != nil {
					t.Fatal(err)
				}
				want := pass
				if want == "" {
					want = "streaming"
				}
				if report.Pass != want || report.Variant != variant {
					t.Fatalf("wrong selection: %s", data)
				}
				if variant == "nearly-full-disk" {
					if !report.DiskFull || r.ManifestBytes != 0 || report.Planned != 0 {
						t.Fatalf("did not fail closed: %s", data)
					}
					return
				}
				if report.Planned+report.Resumed != 3 || (report.Resumed > 0) != (variant == "resumed") || (report.Descriptors == report.ResultEntries) != (variant == "unique-descriptor") || report.ResultEntries < r.Files {
					t.Fatalf("incorrect counts: %s", data)
				}
				if report.AfterResult.PeakHeapBytes == 0 || report.AfterResult.Seconds <= 0 || !report.AfterResult.RSSPassed {
					t.Fatalf("missing result phase: %s", data)
				}
				if want == "streaming" && (report.AfterSnapshot.PeakWorkspaceBytes < r.ManifestBytes || report.AfterSnapshot.PeakManifestCopyBytes != r.ManifestBytes) {
					t.Fatalf("lost spool peak: %s", data)
				}
			})
		}
	}
}

func TestSeedScaleLegacyPlanning(t *testing.T) {
	t.Setenv("BREEZE_BACKUP_ACCEPTANCE_PASS", "legacy")
	t.Setenv("BREEZE_BACKUP_ACCEPTANCE_VARIANT", "standard")
	for _, percent := range []int{0, 100} {
		t.Run(strconv.Itoa(percent), func(t *testing.T) {
			t.Chdir(t.TempDir())
			r := measureSeedScale(t, 5, 5, percent)
			r.evaluate(t)
			if r.PlanWindows != 1 || r.Planned != r.uploads() {
				t.Fatalf("missing legacy plan: %+v", r)
			}
		})
	}
}

func TestSeedScaleDirectoryEntries(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fixture uses Unix directory modes")
	}
	for _, pass := range []string{"legacy", "streaming"} {
		t.Run(pass, func(t *testing.T) {
			t.Chdir(t.TempDir())
			root, err := filepath.Abs(seedScaleRoot)
			if err != nil {
				t.Fatal(err)
			}
			att := seedScaleFixture(t, root, 5, 5, 0)
			if err := os.Chmod(filepath.Join(root, "g00000"), 0700); err != nil {
				t.Fatal(err)
			}
			r := seedScaleResult{Files: 5, BaseFiles: 5, Pass: pass, Variant: "unique-descriptor"}
			seedScaleSnapshot(t, root, att, &r)
			if r.ResultEntries <= 5 || r.Descriptors != r.ResultEntries || r.Planned != 5 {
				t.Fatalf("missing directory entries: %+v", r)
			}
		})
	}
}
