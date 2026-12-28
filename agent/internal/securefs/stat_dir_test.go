package securefs

import (
	"os"
	"path/filepath"
	"testing"
)

// The restore asks StatFile whether an excluded folder already exists, so a
// directory must be reported on every platform, Windows included.
func TestStatFileReportsDirectory(t *testing.T) {
	base := t.TempDir()
	if err := os.Mkdir(filepath.Join(base, "existing"), 0o700); err != nil {
		t.Fatal(err)
	}
	info, err := StatFile(base, "existing")
	if err != nil || !info.IsDir() {
		t.Fatalf("info=%v err=%v", info, err)
	}
}
