package bmr

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// objectServer answers every object with "new content" and counts requests.
func objectServer(t *testing.T) (*recoveryDownloadProvider, *atomic.Int64) {
	t.Helper()
	var asked atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked.Add(1)
		_, _ = w.Write([]byte("new content"))
	}))
	t.Cleanup(server.Close)
	return newRecoveryDownloadProvider(context.Background(), server.URL, "brz_rec_test", &AuthenticatedDownloadDescriptor{
		Type: "breeze_proxy", Method: "GET", URL: server.URL + "/dl", TokenHeaderName: "authorization",
		TokenHeaderFormat: "Bearer <recovery-token>", PathQueryParam: "path", PathPrefix: "snapshots/snap-map",
	}), &asked
}

var otherTime = time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)

// otherFile creates a file that no recovery may change, and returns a check.
func otherFile(t *testing.T, mode os.FileMode) (name string, unchanged func()) {
	t.Helper()
	name = filepath.Join(t.TempDir(), "other")
	if err := os.WriteFile(name, []byte("other"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(name, otherTime, otherTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(name, mode); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(name, 0o600) }) // Windows removes no read-only file.
	before, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	return name, func() {
		t.Helper()
		after, err := os.Stat(name)
		if err != nil || after.Mode() != before.Mode() || !after.ModTime().Equal(otherTime) {
			t.Fatalf("the other file is %v %v %v, want %v %v", after.Mode(), after.ModTime(), err, before.Mode(), otherTime)
		}
		wantFile(t, name, "other")
	}
}

// restoreOne recovers a single file over HTTP and returns the failed count
// and the warnings.
func restoreOne(t *testing.T, target string, provider providers.BackupProvider) (restored, failed int, warnings string) {
	t.Helper()
	manifest := contentManifest(target)
	manifest.Files[0].Mode = 0o644
	manifest.Files[0].ModTime = time.Date(2026, 1, 2, 3, 4, 5, 123456700, time.UTC)
	restored, _, lines, failed, _ := restoreFiles(context.Background(), manifest, nil, nil, RecoveryConfig{}, provider)
	return restored, failed, strings.Join(lines, "\n")
}

// A restore target is opened without following a link at its own name, also
// one that was not there a moment before.
func TestRecoveryDownload_TargetIsOpenedWithoutFollowingALink(t *testing.T) {
	for _, missing := range []bool{false, true} {
		provider, asked := objectServer(t)
		target := filepath.Join(t.TempDir(), "file")
		if err := os.WriteFile(target, []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}
		symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
		other, unchanged := otherFile(t, 0o600)
		leads := other
		if missing {
			leads = other + " missing"
		}
		beforeOpenExisting = func(path string) {
			if err := os.Remove(path); err != nil {
				t.Error(err)
			}
			if err := os.Symlink(leads, path); err != nil {
				t.Error(err)
			}
		}
		t.Cleanup(func() { beforeOpenExisting = func(string) {} })
		restored, failed, warnings := restoreOne(t, target, provider)
		if restored != 0 || failed != 1 || !strings.Contains(warnings, target) {
			t.Fatalf("restored %d, failed %d, %q", restored, failed, warnings)
		}
		if asked.Load() != 0 {
			t.Fatalf("the server was asked %d times", asked.Load())
		}
		unchanged()
		if _, err := os.Lstat(other + " missing"); !os.IsNotExist(err) {
			t.Fatalf("something was created behind the link: %v", err)
		}
		wantLinkTo(t, target, leads)
	}
}

// swapAfterDownload runs swap when the file is written and closed.
type swapAfterDownload struct {
	*recoveryDownloadProvider
	swap func(local string)
}

func (p swapAfterDownload) downloadFile(remote, local string) (os.FileInfo, error) {
	info, err := p.recoveryDownloadProvider.downloadFile(remote, local)
	p.swap(local)
	return info, err
}

func (p swapAfterDownload) Download(remote, local string) error {
	_, err := p.downloadFile(remote, local)
	return err
}

// Mode and times go to the file that was written, not to what stands at its
// name afterwards.
func TestRecoveryDownload_MetadataGoesToTheWrittenFile(t *testing.T) {
	for _, kind := range []string{"a link", "another file"} {
		t.Run(kind, func(t *testing.T) {
			provider, _ := objectServer(t)
			target := filepath.Join(t.TempDir(), "file")
			other, unchanged := otherFile(t, 0o600)
			symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
			put := os.Symlink
			if kind == "another file" {
				put = os.Link
			}
			restored, failed, warnings := restoreOne(t, target, swapAfterDownload{provider, func(local string) {
				if err := os.Remove(local); err != nil {
					t.Error(err)
				}
				if err := put(other, local); err != nil {
					t.Error(err)
				}
			}})
			if restored != 0 || failed != 1 || !strings.Contains(warnings, target) {
				t.Errorf("restored %d, failed %d, %q", restored, failed, warnings)
			}
			unchanged()
		})
	}
}

// An ordinary file is written in place, a read-only one too where that is
// possible, and both get the recorded mode and times.
func TestRecoveryDownload_OrdinaryTargets(t *testing.T) {
	for _, kind := range []string{"new", "existing", "read-only"} {
		provider, asked := objectServer(t)
		target := filepath.Join(t.TempDir(), "file")
		var before os.FileInfo
		if kind != "new" {
			if err := os.WriteFile(target, []byte("old content, and longer"), 0o600); err != nil {
				t.Fatal(err)
			}
			if kind == "read-only" {
				if err := os.Chmod(target, 0o400); err != nil {
					t.Fatal(err)
				}
			}
			var err error
			if before, err = os.Stat(target); err != nil || !os.SameFile(before, before) {
				t.Fatal(err)
			}
		}
		restored, failed, warnings := restoreOne(t, target, provider)
		if restored != 1 || failed != 0 || warnings != "" || asked.Load() != 1 {
			t.Fatalf("%s: restored %d, failed %d, asked %d, %q", kind, restored, failed, asked.Load(), warnings)
		}
		wantFile(t, target, "new content")
		after, err := os.Stat(target)
		if err != nil || before != nil && !os.SameFile(before, after) {
			t.Fatalf("%s: the file was not written in place (%v)", kind, err)
		}
		if want := time.Date(2026, 1, 2, 3, 4, 5, 123456700, time.UTC); !after.ModTime().Equal(want) {
			t.Errorf("%s: time = %v, want %v", kind, after.ModTime(), want)
		}
		if os.PathSeparator == '/' && after.Mode().Perm() != 0o644 {
			t.Errorf("%s: mode = %v", kind, after.Mode())
		}
	}
}

// swapOnOpen puts a link to other, or other itself, at target just before the
// nth time that it is opened.
func swapOnOpen(t *testing.T, target, other, kind string, nth int) {
	t.Helper()
	symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
	put := os.Symlink
	if kind == "another file" {
		put = os.Link
	}
	beforeOpenExisting = func(path string) {
		if path != target {
			return
		}
		if nth--; nth != 0 {
			return
		}
		if err := os.Chmod(path, 0o600); err != nil { // Windows removes no read-only file.
			t.Error(err)
		}
		if err := os.Remove(path); err != nil {
			t.Error(err)
		}
		if err := put(other, path); err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(func() {
		beforeOpenExisting = func(string) {}
		if nth > 0 {
			t.Error("nothing was put in place")
		}
	})
}

// Only the file that was looked at becomes writable for the retry.
func TestClearReadOnly_StaysOnTheFile(t *testing.T) {
	for _, kind := range []string{"a link", "another file"} {
		t.Run(kind, func(t *testing.T) {
			target := filepath.Join(t.TempDir(), "file")
			other := filepath.Join(t.TempDir(), "other")
			for _, name := range []string{target, other} {
				if err := os.WriteFile(name, []byte("x"), 0o400); err != nil {
					t.Fatal(err)
				}
			}
			t.Cleanup(func() { _ = os.Chmod(other, 0o600) }) // Windows removes no read-only file.
			swapOnOpen(t, target, other, kind, 1)
			if restored, err := clearReadOnly(target); restored || err == nil {
				t.Errorf("cleared = %v, err = %v", restored, err)
			}
			if info, err := os.Stat(other); err != nil || info.Mode().Perm()&0o200 != 0 {
				t.Errorf("the other file is %v %v", info.Mode(), err)
			}
		})
	}
	target := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(target, []byte("x"), 0o400); err != nil {
		t.Fatal(err)
	}
	if restored, err := clearReadOnly(target); !restored || err != nil {
		t.Fatalf("an ordinary file: cleared = %v, err = %v", restored, err)
	}
}

// The same in a whole recovery: the entry is reported.
func TestRecoveryDownload_RetryForAReadOnlyTarget(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root needs no retry")
	}
	provider, asked := objectServer(t)
	target := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(target, []byte("old"), 0o400); err != nil {
		t.Fatal(err)
	}
	other, unchanged := otherFile(t, 0o400)
	swapOnOpen(t, target, other, "a link", 2) // The first open fails: it is read-only.
	restored, failed, warnings := restoreOne(t, target, provider)
	if restored != 0 || failed != 1 || asked.Load() != 0 || !strings.Contains(warnings, target) {
		t.Errorf("restored %d, failed %d, asked %d, %q", restored, failed, asked.Load(), warnings)
	}
	unchanged()
}

// A file that replaced a link is known too when its mode and times are set.
func TestRecoveryDownload_MetadataAfterALinkWasReplaced(t *testing.T) {
	for _, kind := range []string{"a link", "another file"} {
		t.Run(kind, func(t *testing.T) {
			provider, _ := objectServer(t)
			target := filepath.Join(t.TempDir(), "file")
			symlinkOrSkip(t, "nowhere", target)
			other, unchanged := otherFile(t, 0o600)
			swapOnOpen(t, target, other, kind, 1)
			restored, failed, warnings := restoreOne(t, target, provider)
			if restored != 0 || failed != 1 || !strings.Contains(warnings, target) {
				t.Errorf("restored %d, failed %d, %q", restored, failed, warnings)
			}
			unchanged()
		})
	}
}
