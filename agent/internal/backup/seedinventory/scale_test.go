package seedinventory

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"
)

func scaleSize(t *testing.T, key string, fallback, limit int) int {
	t.Helper()
	if os.Getenv(key) == "" {
		return fallback
	}
	n, err := strconv.Atoi(os.Getenv(key))
	if err != nil || n < 1 || n > limit {
		t.Fatalf("%s must be in [1,%d]", key, limit)
	}
	return n
}

func TestInventoryScale(t *testing.T) {
	n, limit := 5000, 20000
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE") == "1" {
		n, limit = 5_000_000, 5_000_000
	}
	n = scaleSize(t, "BREEZE_BACKUP_INVENTORY_FILES", n, limit)
	perDir := scaleSize(t, "BREEZE_BACKUP_INVENTORY_FILES_PER_DIR", 8, limit)
	o := fixture(t)
	walked := 0
	o.Skip = func(_ string, f os.FileInfo) bool {
		if !f.IsDir() {
			walked++
		}
		return false
	}
	o.segmentSize = 32768
	if n < 32768 {
		o.segmentSize = 128
	}
	var peak uint64
	var next time.Time
	sample := func() {
		if time.Now().Before(next) {
			return
		}
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		peak = max(peak, m.HeapInuse)
		next = time.Now().Add(time.Second)
	}
	o.Progress = func(Progress) { sample() }
	// Include a two-million-path base index at full scale.
	base := make(map[string]struct{}, n*2/5)
	o.Done = func(path string) bool { _, ok := base[path]; return ok }
	for i := n; i > 0; i-- {
		rel := fmt.Sprintf("data/%09d/%09d", (i-1)/perDir, i)
		if i > n*3/5 {
			base["path_0/"+rel] = struct{}{}
		}
		// Sparse files preserve the exact size-order assertion.
		put(t, o.Roots[0], rel, "")
		if err := os.Truncate(filepath.Join(o.Roots[0], rel), int64(i)); err != nil {
			t.Fatal(err)
		}
	}
	sample()
	count := 0
	err := Run(t.Context(), o, func(r Record) error {
		count++
		if count%1024 == 0 {
			sample()
		}
		if int64(count) != r.Size {
			return fmt.Errorf("at %d got %d", count, r.Size)
		}
		return nil
	})
	if err != nil || count != n-len(base) {
		t.Fatalf("%d: %v", count, err)
	}
	if walked != n {
		t.Fatalf("walked %d of %d", walked, n)
	}
	next = time.Time{}
	sample()
	for _, name := range StateFiles() {
		info, err := os.Stat(filepath.Join(o.Dir, name))
		if err == nil {
			t.Logf("%s %d bytes for %d files", name, info.Size(), n)
		} else if !os.IsNotExist(err) {
			t.Fatal(err)
		}
	}
	rss := peakRSSBytes()
	t.Logf("%d records, heap in use %d, peak RSS %d", count, peak, rss)
	if peak > 2<<30 || rss == 0 || rss > 3<<30 {
		t.Fatal("W00a budget exceeded or RSS unavailable")
	}
}
