package sim

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/httputil"
)

const (
	defaultLedgerPoll = 15 * time.Second
	joinWorkers       = 8
	joinAttempts      = 5
)

// ledgerPoll is how often open rows are re-read while waiting; tests shorten it.
var ledgerPoll = defaultLedgerPoll

// joinRows reads each command's final row from the admin API into the ledger,
// then re-reads the rows still sent until none is left or wait has passed.
func (c *Commander) joinRows(ctx context.Context, l *Ledger, wait time.Duration) error {
	token, err := c.login(ctx)
	if err != nil {
		return err
	}
	deadline := time.Now().Add(wait)
	for first := true; ; first = false {
		targets := l.joinTargets(first)
		if len(targets) == 0 {
			return nil
		}
		if !first {
			if time.Now().After(deadline) || !sleepCtx(ctx, ledgerPoll) {
				return nil
			}
			if token, err = c.login(ctx); err != nil { // a long wait outlives the access token
				return err
			}
		}
		var wg sync.WaitGroup
		sem := make(chan struct{}, joinWorkers)
		for id, deviceID := range targets {
			sem <- struct{}{}
			wg.Add(1)
			go func() {
				defer func() { <-sem; wg.Done() }()
				row, status, err := c.readRow(ctx, token, deviceID, id)
				switch {
				case err == nil && status == http.StatusOK:
					l.SetRow(id, row)
				default:
					l.rowMissing(id, status == http.StatusNotFound)
				}
			}()
		}
		wg.Wait()
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("ledger join cut off: %w", err)
		}
	}
}

// readRow is one GET /devices/:id/commands/:commandId, waiting out 429s.
func (c *Commander) readRow(ctx context.Context, token, deviceID, commandID string) (RowState, int, error) {
	url := c.ServerURL + "/api/v1/devices/" + deviceID + "/commands/" + commandID
	for attempt := 1; ; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return RowState{}, 0, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := c.Client.Do(req)
		if err != nil {
			return RowState{}, 0, err
		}
		var out struct {
			Data struct {
				Status string `json:"status"`
				Result *struct {
					TimedOutBy string `json:"timedOutBy"`
				} `json:"result"`
			} `json:"data"`
		}
		var decodeErr error
		if resp.StatusCode == http.StatusOK {
			decodeErr = json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&out)
		}
		retryAfter := httputil.ParseRetryAfter(resp.Header, time.Now())
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests && attempt < joinAttempts {
			if !sleepCtx(ctx, max(retryAfter, time.Second)) {
				return RowState{}, resp.StatusCode, ctx.Err()
			}
			continue
		}
		if decodeErr == nil && resp.StatusCode == http.StatusOK && out.Data.Status == "" {
			decodeErr = fmt.Errorf("command row without a status")
		}
		row := RowState{Status: out.Data.Status, TimedOut: out.Data.Result != nil && out.Data.Result.TimedOutBy != ""}
		return row, resp.StatusCode, decodeErr
	}
}
