package storagesession

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestSeedHashOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p, _ := digestStore(t, "valid")
		var plan []providers.PlannedUpload
		for _, name := range []string{"a", "b", "c"} {
			plan = append(plan, providers.PlannedUpload{Key: objKey(name), LocalPath: writeTempData(t, []byte(name))})
		}
		p.PrepareUploads(plan)
		releaseA, releaseC := make(chan struct{}), make(chan struct{})
		var counts [3]atomic.Int32
		p.batch.beforeHash = func(key string) {
			for i, e := range plan {
				if key != e.Key || counts[i].Add(1) != 1 {
					continue
				}
				switch i {
				case 0:
					<-releaseA
				case 2:
					<-releaseC
				}
			}
		}
		put := func(i int) {
			data := []byte{byte('a' + i)}
			d, err := p.boundPut(t.Context(), bytes.NewReader(data), plan[i].Key, 1, "A", false)
			if err != nil || d.SHA256 != fmt.Sprintf("%x", sha256.Sum256(data)) {
				t.Errorf("file %d: %+v %v", i, d, err)
			}
		}
		// A claims its own file first. B must skip A while looking ahead.
		// Conversely C arrives while B is hashing C on its behalf.
		var workers sync.WaitGroup
		workers.Go(func() { put(0) })
		synctest.Wait()
		workers.Go(func() { put(1) })
		synctest.Wait()
		workers.Go(func() { put(2) })
		synctest.Wait()
		close(releaseC)
		close(releaseA)
		workers.Wait()
		for i := range counts {
			if n := counts[i].Load(); n != 1 {
				t.Errorf("file %d hashed %d times", i, n)
			}
		}
	})
}
