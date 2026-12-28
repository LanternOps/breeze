//go:build windows

package tools

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/wire"
)

func junctionOrSkip(t *testing.T, at, target string) string {
	t.Helper()
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", at, target).CombinedOutput(); err != nil {
		t.Skipf("no junction can be made here: %v (%s)", err, out)
	}
	// The junction itself, never its target, even if a test fails midway.
	t.Cleanup(func() { _ = os.Remove(at) })
	return at
}

func TestFolderJunctionIntoItselfIsRefused(t *testing.T) {
	for action, run := range map[string]func(from, to string) CommandResult{"copy": copyTo, "move": moveTo} {
		t.Run(action, func(t *testing.T) {
			_, folder := folderWithFile(t)
			junction := junctionOrSkip(t, filepath.Join(t.TempDir(), "J"), filepath.Join(folder, "sub"))
			before := countEntries(t, folder)
			wantRefusedAsSame(t, run(folder, filepath.Join(junction, "Data")))
			if after := countEntries(t, folder); after != before {
				t.Errorf("%d entries, had %d: something was created", after, before)
			}
			wantContent(t, filepath.Join(folder, "report.txt"))
		})
	}
}

func TestFolderJunctionInTheTargetIntoTheSourceIsRefused(t *testing.T) {
	parent, folder := folderWithFile(t)
	target := filepath.Join(parent, "Copy")
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	junctionOrSkip(t, filepath.Join(target, "sub"), folder)
	before := countEntries(t, folder)
	wantRefusedAsSame(t, copyTo(folder, target))
	if after := countEntries(t, folder); after != before {
		t.Errorf("%d entries, had %d", after, before)
	}
}

func TestFolderJunctionInTheSourceIsLeftOutAndCounted(t *testing.T) {
	parent, folder := folderWithFile(t)
	outside := t.TempDir()
	putFile(t, filepath.Join(outside, "outside.txt"), "outside")
	junctionOrSkip(t, filepath.Join(folder, "junction"), outside)
	target := filepath.Join(parent, "Copy")
	res := copyTo(folder, target)
	if res.Status != "completed" || !strings.Contains(res.Stdout, `"skippedLinks":1`) {
		t.Fatalf("%q %q %q", res.Status, res.Error, res.Stdout)
	}
	wantContent(t, filepath.Join(target, "report.txt"))
	if _, err := os.Lstat(filepath.Join(target, "junction")); err == nil {
		t.Error("something was made in the place of the junction")
	}
}

func TestFolderJunctionItselfIsNotCopied(t *testing.T) {
	parent, folder := folderWithFile(t)
	junction := junctionOrSkip(t, filepath.Join(parent, "J"), folder)
	if res := copyTo(junction, filepath.Join(parent, "Copy")); res.Status != "failed" || !strings.Contains(res.Error, "a link to a folder is not copied") {
		t.Errorf("%q %q", res.Status, res.Error)
	}
}

func TestFolderShortNameOfAnotherFileIsNotReplaced(t *testing.T) {
	long := putFile(t, filepath.Join(t.TempDir(), "Report of the year.txt"), "year")
	short := filepath.Join(filepath.Dir(long), filepath.Base(shortPathForTest(t, long)))
	if strings.EqualFold(filepath.Base(short), filepath.Base(long)) {
		t.Skip("this volume makes no short names")
	}
	res := WriteFile(map[string]any{"path": short, "content": "new"})
	if res.Status != "failed" || res.ErrorCode != wire.ErrCodePathExists {
		t.Errorf("%q %q %q", res.Status, res.ErrorCode, res.Error)
	}
	wantText(t, long, "year")
	if res := WriteFile(map[string]any{"path": long, "content": "new"}); res.Status != "completed" {
		t.Error(res.Error)
	}
	wantText(t, long, "new")
}
