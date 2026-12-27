package backup

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestSeedCrashes(t *testing.T) {
	for _, test := range []struct {
		name, second string
		want         bool
	}{
		{"twice", "a", true},
		{"different", "b", false},
		{"clean", "", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			root, err := os.OpenRoot(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = root.Close() }()
			for i, path := range []string{"a", test.second, ""} {
				c, err := openSeedCrashes(root)
				if err != nil {
					t.Fatal(err)
				}
				// Two abnormal ends put a file off. They never give it up.
				got, err := c.lookup("a")
				if err != nil || got.Reason != "" || got.putOff() != (i == 2 && test.want) {
					t.Fatalf("slice %d record %+v err %v", i, got, err)
				}
				if path != "" {
					if err := c.begin(path); err != nil {
						t.Fatal(err)
					}
					// Simulate the process exiting inside the uploader, without end.
				} else if i == 1 {
					if err := c.begin("a"); err != nil {
						t.Fatal(err)
					}
					if err := c.end(); err != nil {
						t.Fatal(err)
					}
				}
				if err := c.close(); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

func TestSeedCrashesRetire(t *testing.T) {
	state, err := openStateRoot(privateStreamStage(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = state.Close() }()
	for i := range 2 {
		dir, release, err := lockInventoryLayout(state, "layout")
		if err != nil {
			t.Fatal(err)
		}
		c, err := openSeedCrashes(dir)
		if err != nil {
			t.Fatal(err)
		}
		for j := range coverageSampleLimit + 5 {
			path := fmt.Sprintf("p/%d\xff", j)
			if i == 0 {
				if err := c.record(path, "unreadable"); err != nil {
					t.Fatal(err)
				}
			} else if got, err := c.reason(path); got != "unreadable" || err != nil {
				t.Fatalf("%s: %q %v", path, got, err)
			}
		}
		if got, err := c.reason("p/1\xfe"); got != "" || err != nil {
			t.Fatalf("other path: %q %v", got, err)
		}
		if i == 0 {
			if err := c.saveRate(12.5); err != nil {
				t.Fatal(err)
			}
		} else if c.rate != 12.5 {
			t.Fatal(c.rate)
		}
		if err := c.close(); err != nil {
			t.Fatal(err)
		}
		release()
		if err := dir.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if err := removeInventory(state, "layout"); err != nil {
		t.Fatal(err)
	}
}

func TestSeedCrashesTornTail(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	c, err := openSeedCrashes(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.record("good", "unreadable"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.log.WriteAt([]byte{0, 0, 0, 10, '{'}, c.size); err != nil {
		t.Fatal(err)
	}
	if err := c.close(); err != nil {
		t.Fatal(err)
	}
	resumed, err := openSeedCrashes(root)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := resumed.reason("good"); err != nil || got != "unreadable" {
		t.Fatalf("prior entry: %q %v", got, err)
	}
	if file, err := resumed.log.Stat(); err != nil || file.Size() != c.size {
		t.Fatalf("torn tail retained: %v %v", file, err)
	}
	if err := resumed.close(); err != nil {
		t.Fatal(err)
	}
}

func TestSeedCrashesRejectLink(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	if err := root.WriteFile("target", []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := root.Symlink("target", "outstanding"); err != nil {
		t.Skip(err)
	}
	if c, err := openSeedCrashes(root); err == nil {
		if err := c.close(); err != nil {
			t.Fatal(err)
		}
		t.Fatal("accepted a linked outstanding file")
	}
}

type poisonSession struct {
	*checkpointSession
	first   bool
	entered atomic.Int32
	full    chan struct{}
}

func (p *poisonSession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") {
		if p.first {
			if p.entered.Add(1) == 8 {
				close(p.full)
			}
			// All eight uploads must be active when the poison file crashes.
			<-p.full
		}
		if strings.HasSuffix(key, "/a.gz") {
			os.Exit(41)
		}
		if p.first {
			<-ctx.Done()
			return providers.UploadDigest{}, ctx.Err()
		}
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func TestSeedPoisonBatch(t *testing.T) {
	defer setUploadConcurrencyForTest(8)()
	m, p, root := checkpointManager(t)
	if attempt := os.Getenv("BREEZE_TEST_POISON_ATTEMPT"); attempt != "" {
		m.config.Paths = []string{os.Getenv("BREEZE_TEST_POISON_ROOT")}
		m.config.StagingDir = os.Getenv("BREEZE_TEST_POISON_STAGE")
		m.seedJournalForTest = m.config.StagingDir
		m.config.Provider = &poisonSession{checkpointSession: p, first: attempt == "1", full: make(chan struct{})}
		_, err := m.RunBackupContext(t.Context(), nil)
		t.Fatalf("poison file failed to crash process: %v", err)
	}
	for _, name := range []string{"a", "b", "c", "d", "e", "f", "g"} {
		createTempFile(t, root, name, "abc")
	}
	for attempt := 1; attempt <= 2; attempt++ {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestSeedPoisonBatch$")
		// os.Exit skips the helper's deferred test directory cleanup.
		tmp := t.TempDir()
		cmd.Env = append(os.Environ(), "TMPDIR="+tmp, "TMP="+tmp, "TEMP="+tmp,
			fmt.Sprintf("BREEZE_TEST_POISON_ATTEMPT=%d", attempt),
			"BREEZE_TEST_POISON_ROOT="+root, "BREEZE_TEST_POISON_STAGE="+m.GetStagingDir())
		out, err := cmd.CombinedOutput()
		cancel()
		if exit, ok := errors.AsType[*exec.ExitError](err); !ok || exit.ExitCode() != 41 {
			t.Fatalf("attempt %d: %v %s", attempt, err, out)
		}
	}
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || job.Snapshot == nil || job.FilesBackedUp != 7 {
		t.Fatalf("healthy neighbours failed to commit: %+v %v", job, err)
	}
	for _, f := range job.Snapshot.Files {
		if f.SourcePath == filepath.Join(root, "a") {
			t.Fatal("the poison file was not put off")
		}
	}
	// Its last try belongs to the end of the series, not to this slice.
	if c := job.SeedResult; len(job.Snapshot.Coverage.Outstanding) != 0 || c.StopReason != "inventory_exhausted" || len(c.Coverage.PendingRoots) != 1 {
		t.Fatalf("poison file not pending: %+v", c)
	}
}

func TestSeedCrashBatchIsolation(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	for i := range 2 {
		c, err := openSeedCrashes(root)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if err := c.begin("a", "b\xff"); err != nil {
				t.Fatal(err)
			}
		} else {
			if !c.suspect("a") || !c.suspect("b\xff") || c.suspect("b") {
				t.Fatal("wrong suspect set")
			}
			if err := c.begin("a", "b\xff"); err == nil {
				t.Fatal("suspects must be isolated")
			}
		}
		if err := c.close(); err != nil {
			t.Fatal(err)
		}
	}
}
