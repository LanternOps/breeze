package backup

import (
	"fmt"
	"os"
	"testing"
)

func TestSeedCrashes(t *testing.T) {
	for _, test := range []struct{ name, second, want string }{
		{"twice", "a", "set_aside_after_crashes"},
		{"different", "b", ""},
		{"clean", "", ""},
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
				got, err := c.reason("a")
				if err != nil || (i < 2 && got != "") || (i == 2 && got != test.want) {
					t.Fatalf("slice %d reason %q err %v", i, got, err)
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
