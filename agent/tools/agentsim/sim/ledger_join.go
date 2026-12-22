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
	unreadRetries     = 3 // extra passes for rows that could not be read
	listPageSize      = 100
)

// ledgerPoll is how often open rows are re-read while waiting; tests shorten it.
var ledgerPoll = defaultLedgerPoll

// joinRows reads each command's final row from the admin API into the ledger,
// then re-reads the rows still open until none is left or wait has passed.
func (c *Commander) joinRows(ctx context.Context, l *Ledger, wait time.Duration) error {
	if c.currentToken() == "" {
		if _, err := c.relogin(ctx, ""); err != nil {
			return err
		}
	}
	c.findUnknownDispatches(ctx, l)
	deadline := time.Now().Add(wait)
	retries, relisted := 0, false
	for {
		targets, _ := l.joinTargets()
		if len(targets) == 0 {
			if relisted {
				return nil
			}
			relisted = true
			c.findUnknownDispatches(ctx, l) // a row can be committed after the first list
			continue
		}
		var wg sync.WaitGroup
		sem := make(chan struct{}, joinWorkers)
		for id, deviceID := range targets {
			sem <- struct{}{}
			wg.Add(1)
			go func() {
				defer func() { <-sem; wg.Done() }()
				row, status, err := c.readRow(ctx, deviceID, id)
				if err == nil && status == http.StatusOK {
					l.SetRow(id, row)
					return
				}
				l.rowMissing(id, status == http.StatusNotFound)
			}()
		}
		wg.Wait()
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("ledger join cut off: %w", err)
		}
		left, unread := l.joinTargets()
		switch {
		case len(left) == 0:
			continue
		case time.Now().Before(deadline):
		case unread && retries < unreadRetries:
			retries++
		default:
			return nil
		}
		if !sleepCtx(ctx, ledgerPoll) {
			return fmt.Errorf("ledger join cut off: %w", ctx.Err())
		}
	}
}

// findUnknownDispatches lists the commands of devices whose dispatch answer was
// lost, and adds the rows this run created but never learned the id of.
func (c *Commander) findUnknownDispatches(ctx context.Context, l *Ledger) {
	devices, since, started := c.unknown()
	var left, unfound uint64
	for deviceID, n := range devices {
		if err := c.addUnknownRows(ctx, l, deviceID, since, started); err != nil {
			left += n
		} else if found := c.found[deviceID]; found < n {
			unfound += n - found
		}
	}
	l.setUnknownDispatches(left, unfound)
}

// addUnknownRows also counts what it adds, in c.found.
func (c *Commander) addUnknownRows(ctx context.Context, l *Ledger, deviceID string, since, started time.Time) error {
	if since.IsZero() {
		return fmt.Errorf("no server clock to tell this run's rows from earlier ones")
	}
	if c.found == nil {
		c.found = map[string]uint64{}
	}
	seen := map[string]bool{}
	for page := 1; ; page++ {
		var out struct {
			Data []struct {
				ID        string    `json:"id"`
				Type      string    `json:"type"`
				CreatedAt time.Time `json:"createdAt"`
			} `json:"data"`
		}
		status, err := c.get(ctx, fmt.Sprintf("/api/v1/devices/%s/commands?limit=%d&page=%d", deviceID, listPageSize, page), &out)
		if err != nil || status != http.StatusOK {
			return fmt.Errorf("list commands: HTTP %d: %v", status, err)
		}
		older, news := false, false // newest first
		for _, row := range out.Data {
			news = news || !seen[row.ID]
			seen[row.ID] = true
			// The Date header has whole seconds.
			if row.CreatedAt.Before(since.Add(-2 * time.Second)) {
				older = true
			} else if row.Type == c.Cfg.CommandType && !l.isDispatched(row.ID) {
				l.dispatchedAt(row.ID, deviceID, started.Add(row.CreatedAt.Sub(since)))
				c.found[deviceID]++
			}
		}
		if older || !news || len(out.Data) < listPageSize { // no news: the server repeats itself
			return nil
		}
	}
}

// readRow is one GET /devices/:id/commands/:commandId.
func (c *Commander) readRow(ctx context.Context, deviceID, commandID string) (RowState, int, error) {
	var out struct {
		Data struct {
			ID     string `json:"id"`
			Status string `json:"status"`
			Result *struct {
				Status     string `json:"status"`
				Error      string `json:"error"`
				TimedOutBy string `json:"timedOutBy"`
			} `json:"result"`
		} `json:"data"`
	}
	status, err := c.get(ctx, "/api/v1/devices/"+deviceID+"/commands/"+commandID, &out)
	if err == nil && status == http.StatusOK && (out.Data.Status == "" || canonicalID(out.Data.ID) != canonicalID(commandID)) {
		err = fmt.Errorf("asked for command %s, got the row of %q with status %q", commandID, out.Data.ID, out.Data.Status)
	}
	row := RowState{Status: out.Data.Status}
	if res := out.Data.Result; res != nil {
		row.TimedOut, row.Result, row.Error = res.TimedOutBy != "", res.Status, res.Error
	}
	return row, status, err
}

// get is an admin GET that waits out 429s and logs in again on a 401.
func (c *Commander) get(ctx context.Context, path string, out any) (int, error) {
	for attempt := 1; ; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.ServerURL+path, nil)
		if err != nil {
			return 0, err
		}
		token := c.currentToken()
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := c.Client.Do(req)
		if err != nil {
			return 0, err
		}
		var decodeErr error
		if resp.StatusCode == http.StatusOK {
			decodeErr = json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(out)
		}
		retryAfter := httputil.ParseRetryAfter(resp.Header, time.Now())
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if attempt < joinAttempts {
			switch resp.StatusCode {
			case http.StatusUnauthorized:
				if _, err := c.relogin(ctx, token); err != nil {
					return resp.StatusCode, err
				}
				continue
			case http.StatusTooManyRequests:
				if !sleepCtx(ctx, max(retryAfter, time.Second)) {
					return resp.StatusCode, ctx.Err()
				}
				continue
			}
		}
		return resp.StatusCode, decodeErr
	}
}
