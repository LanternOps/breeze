package backup

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSeedCrashRecoveryDamage(t *testing.T) {
	for _, tc := range []struct {
		name   string
		header int64
		middle bool
	}{
		{"zero tail", 0, false}, {"zero body", 4, false}, {"middle", 4, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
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
			good := c.size
			if err := c.record("bad", "unreadable"); err != nil {
				t.Fatal(err)
			}
			offset := good + tc.header
			if _, err := c.log.WriteAt(make([]byte, c.size-offset), offset); err != nil {
				t.Fatal(err)
			}
			if tc.middle {
				if err := c.record("later", "unreadable"); err != nil {
					t.Fatal(err)
				}
			}
			if err := c.close(); err != nil {
				t.Fatal(err)
			}
			resumed, err := openSeedCrashes(root)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resumed.close() }()
			if tc.middle {
				// The entire index is suspect. Retry every file.
				good = 0
			}
			if info, err := resumed.log.Stat(); err != nil || info.Size() != good {
				t.Fatalf("retained %v, want %d: %v", info, good, err)
			}
			for _, path := range []string{"good", "bad", "later"} {
				want := ""
				if path == "good" && !tc.middle {
					want = "unreadable"
				}
				if got, err := resumed.reason(path); err != nil || got != want {
					t.Fatalf("%s: got %q, want %q: %v", path, got, want, err)
				}
			}
		})
	}
}

func TestSeedCrashRecoveryCommitted(t *testing.T) {
	m, p, root := checkpointManager(t)
	p.fail = true
	if _, err := m.RunBackupContext(t.Context(), nil); err == nil || !uploadedSource(p.fakeIssuer, "new") {
		t.Fatal("expected failed publish after journal append", err)
	}
	state, err := openSeedState(seedStateDir(m.GetStagingDir(), "cfg"), false)
	if err != nil {
		t.Fatal(err)
	}
	defer state.close()
	dir, release, err := lockInventoryLayout(state.config, "layout")
	if err != nil {
		t.Fatal(err)
	}
	key := filepath.Join(root, "new")
	c := seedCrashes{dir: dir, previous: map[string]bool{key: true}}
	if err := c.begin(key); err != nil {
		t.Fatal(err)
	}
	release()
	if err := dir.Close(); err != nil {
		t.Fatal(err)
	}
	p.fail = false
	run := &streamRun{}
	if _, err := m.runWithPass(t.Context(), nil, run); err != nil {
		t.Fatal(err)
	}
	if run.seed.crashes.heads[seedBucket([]byte(key))] != 0 || run.seed.crashes.suspect(key) {
		t.Fatal("committed upload treated as crashed")
	}
}

func TestSeedCrashRecoveryHints(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	if err := root.WriteFile("rate", []byte(`{"Rate":3,"LargeRate":400,"Deferred":"YQ=="}`), 0600); err != nil {
		t.Fatal(err)
	}
	c, err := openSeedCrashes(root)
	if err != nil {
		t.Fatal(err)
	}
	if c.rate != 3 {
		t.Fatal(c.rate)
	}
	if err := c.saveRate(5); err != nil {
		t.Fatal(err)
	}
	if err := c.close(); err != nil {
		t.Fatal(err)
	}
	resumed, err := openSeedCrashes(root)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resumed.close() }()
	if resumed.rate != 5 || resumed.largeRate != 400 || resumed.deferred != "a" {
		t.Fatalf("lost series hints %v %v %q", resumed.rate, resumed.largeRate, resumed.deferred)
	}
}
