package seedinventory

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// Exercise the actual segment writer and merge without millions of filesystem entries.
func TestInventoryScale(t *testing.T) {
	n := 5000
	if os.Getenv("BREEZE_BACKUP_ACCEPTANCE") == "1" {
		n = 5_000_000
	}
	o := fixture(t)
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
	// Populate the same store as a completed walk, then reopen through Run.
	// Include a two-million-path base index at full scale.
	base := make(map[string]struct{}, n*2/5)
	o.Done = func(path string) bool { _, ok := base[path]; return ok }
	o.LiveRoots = o.Roots
	o.free = available
	s := store{Options: o, ctx: t.Context()}
	for name, dst := range map[string]*stream{"segments": &s.data, "directories": &s.queue} {
		f, err := os.Create(filepath.Join(o.Dir, name))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { f.Close() })
		*dst = stream{f, sha256.New()}
	}
	if err := s.reset(); err != nil {
		t.Fatal(err)
	}
	for i := n; i > 0; i-- {
		if i%1024 == 0 {
			sample()
		}
		path := fmt.Sprintf("path_0/data/%09d", i)
		if i > n*3/5 {
			base[path] = struct{}{}
		}
		if err := s.add(Record{Path: path, Size: int64(i)}); err != nil {
			t.Fatal(err)
		}
	}
	s.Next = s.QueueEnd
	s.SeedInventoryComplete = true
	if err := s.commit(); err != nil {
		t.Fatal(err)
	}
	if err := s.data.Close(); err != nil {
		t.Fatal(err)
	}
	if err := s.queue.Close(); err != nil {
		t.Fatal(err)
	}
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
	next = time.Time{}
	sample()
	rss := peakRSSBytes()
	t.Logf("%d records, heap in use %d, peak RSS %d", count, peak, rss)
	if peak > 2<<30 || rss == 0 || rss > 3<<30 {
		t.Fatal("W00a budget exceeded or RSS unavailable")
	}
}
