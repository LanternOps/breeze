package backup

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

func TestSeedBudgetStopsFilePass(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	defer SetUploadRetryDelaysForTest(time.Hour)()
	files := poolFiles(t, 64)
	for _, limit := range []error{storagesession.ErrSeedCallsLimit, storagesession.ErrSeedObjectsLimit} {
		t.Run(limit.Error(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				p := newPoolProvider()
				var attempts int
				p.hold = func(context.Context, string) error {
					attempts++
					if attempts > 2 {
						return fmt.Errorf("resolve: %w", limit)
					}
					return nil
				}
				snap, err := createSnapshotWithProgress(t.Context(), p, files, nil, nil, nil, nil)
				if elapsed := time.Since(start); elapsed >= time.Hour {
					t.Errorf("retry delay elapsed: %v", elapsed)
				}
				if !errors.Is(err, limit) || snap != nil || attempts != 3 {
					t.Fatalf("got snapshot=%v err=%v attempts=%d, want one budget stop on third attempt", snap != nil, err, attempts)
				}
			})
		})
	}
}
