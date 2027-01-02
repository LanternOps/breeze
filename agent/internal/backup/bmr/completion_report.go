package bmr

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/httputil"
)

// CompletionReportError says that a recovery ran to its end, but the server
// did not get the report about it.
type CompletionReportError struct {
	// Status is the status of the recovery itself.
	Status string
	Err    error
}

func (e *CompletionReportError) Error() string {
	return fmt.Sprintf("the recovery itself is finished (status: %s); only the report to the server failed, so Breeze does not show the result: %v", e.Status, e.Err)
}

func (e *CompletionReportError) Unwrap() error { return e.Err }

// completionAttemptError is a report that failed. again is set if the same
// report can succeed later.
type completionAttemptError struct {
	err        error
	again      bool
	retryAfter time.Duration
}

func (e *completionAttemptError) Error() string { return e.err.Error() }

func (e *completionAttemptError) Unwrap() error { return e.err }

// reportRecoveryCompletion tells the server how the recovery ended. The
// recovery can have taken hours, so a lost connection, a rate limit or a server
// error is waited out, for backupipc.BMRReportBudget in total: several machines
// behind one address share the limit of the route. The server takes the same
// report twice.
//
// ctx ends the waiting only. A recovery that ended because ctx is done is still
// reported once.
func reportRecoveryCompletion(ctx context.Context, serverURL, token string, result *RecoveryResult) error {
	payload, err := json.Marshal(map[string]any{
		"token":  token,
		"result": result,
	})
	if err != nil {
		return fmt.Errorf("bmr: marshal completion request: %w", err)
	}

	delay := downloadRetryInitialDelay
	var spent time.Duration
	for attempt := 1; ; attempt++ {
		start := time.Now()
		err := postRecoveryCompletion(serverURL, payload)
		if err == nil {
			if attempt > 1 {
				slog.Info("bmr: the server has the report of the recovery now", "attempts", attempt)
			}
			return nil
		}
		spent += time.Since(start)
		var failed *completionAttemptError
		if !errors.As(err, &failed) || !failed.again || ctx.Err() != nil {
			return err
		}
		left := backupipc.BMRReportBudget - spent
		if left <= 0 {
			return fmt.Errorf("gave up after %d attempts in %s: %w", attempt, spent.Round(time.Second), err)
		}
		if attempt == 1 {
			slog.Warn(fmt.Sprintf("bmr: the recovery is finished, but the server did not take the report about it yet. Trying again for up to %d minutes; please do not stop this program", int(backupipc.BMRReportBudget.Minutes())),
				"status", result.Status, "error", err.Error())
		}
		wait := delay
		if failed.retryAfter > 0 {
			wait = failed.retryAfter
		}
		// The last wait is cut, so a long Retry-After does not end the attempts early.
		wait = min(sessionRetryJitter(wait), left)
		if sleepErr := retrySleep(ctx, wait); sleepErr != nil {
			return fmt.Errorf("stopped while waiting to send it again: %w", err)
		}
		spent += wait
		delay = min(delay*2, downloadRetryMaxDelay)
	}
}

// postRecoveryCompletion sends the report once. The timeout of the client
// bounds it.
func postRecoveryCompletion(serverURL string, payload []byte) error {
	req, err := http.NewRequest(http.MethodPost, buildBMRURL(serverURL, "/api/v1/backup/bmr/recover/complete"), bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("bmr: create completion request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := newHTTPClient().Do(req)
	if err != nil {
		// With an answer it is a redirect that the client refused.
		return &completionAttemptError{err: fmt.Errorf("bmr: completion request failed: %w", err), again: resp == nil}
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	failed := &completionAttemptError{
		err:        fmt.Errorf("bmr: completion failed with status %d", resp.StatusCode),
		again:      resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode >= 500,
		retryAfter: httputil.ParseRetryAfter(resp.Header, time.Now()),
	}
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err == nil {
		if message, ok := body["error"].(string); ok && message != "" {
			failed.err = fmt.Errorf("bmr: completion failed with status %d: %s", resp.StatusCode, message)
		}
	}
	return failed
}
