package bmr

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// reportServer signs a recovery in and hands every completion report to
// answer, with its number. The recovery itself is run.
func reportServer(t *testing.T, run func(ctx context.Context) (*RecoveryResult, error), answer func(n int, w http.ResponseWriter, r *http.Request)) (cfg RecoveryConfig, reports *atomic.Int32) {
	t.Helper()
	orig := runRecovery
	runRecovery = func(ctx context.Context, _ RecoveryConfig, _ providers.BackupProvider) (*RecoveryResult, error) {
		return run(ctx)
	}
	t.Cleanup(func() { runRecovery = orig })
	reports = &atomic.Int32{}
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/backup/bmr/recover/authenticate":
			_ = json.NewEncoder(w).Encode(map[string]any{"bootstrap": BootstrapResponse{
				Version: BootstrapResponseVersion, TokenID: "token-1", DeviceID: "device-1", SnapshotID: "snap-1",
				Download: &AuthenticatedDownloadDescriptor{Type: "breeze_proxy", Method: "GET",
					URL: server.URL + "/api/v1/backup/bmr/recover/download", PathPrefix: "snapshots/snap-1"},
				Snapshot: &AuthenticatedSnapshot{ID: "row-1", SnapshotID: "snap-1"},
			}})
		case "/api/v1/backup/bmr/recover/complete":
			var body struct {
				Token  string
				Result RecoveryResult
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Token != "brz_rec_test" || body.Result.Status == "" {
				t.Errorf("report = %+v %v", body, err)
			}
			answer(int(reports.Add(1)), w, r)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	return RecoveryConfig{RecoveryToken: "brz_rec_test", ServerURL: server.URL}, reports
}

func completedRun(context.Context) (*RecoveryResult, error) {
	return &RecoveryResult{Status: "completed", FilesRestored: 3}, nil
}

func dropConnection(t *testing.T, w http.ResponseWriter) {
	t.Helper()
	conn, _, err := w.(http.Hijacker).Hijack()
	if err != nil {
		t.Error(err)
		return
	}
	_ = conn.Close()
}

func captureSlog(t *testing.T) func() string {
	t.Helper()
	var buf bytes.Buffer
	orig := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(orig) })
	return buf.String
}

func withoutJitter(t *testing.T) {
	t.Helper()
	orig := sessionRetryJitter
	sessionRetryJitter = func(d time.Duration) time.Duration { return d }
	t.Cleanup(func() { sessionRetryJitter = orig })
}

// The report of a finished recovery is sent again until the server takes it.
func TestReport_IsSentAgain(t *testing.T) {
	status := func(code int, retryAfter string) func(*testing.T, http.ResponseWriter) {
		return func(_ *testing.T, w http.ResponseWriter) {
			if retryAfter != "" {
				w.Header().Set("Retry-After", retryAfter)
			}
			w.WriteHeader(code)
			_, _ = w.Write([]byte(`{"error":"not now"}`))
		}
	}
	for name, tc := range map[string]struct {
		fail func(*testing.T, http.ResponseWriter)
		want []time.Duration
	}{
		"429 with Retry-After": {status(429, "12"), []time.Duration{12 * time.Second, 12 * time.Second}},
		"429":                  {status(429, ""), []time.Duration{time.Second, 2 * time.Second}},
		"408":                  {status(408, ""), []time.Duration{time.Second, 2 * time.Second}},
		"500":                  {status(500, ""), []time.Duration{time.Second, 2 * time.Second}},
		"502":                  {status(502, ""), []time.Duration{time.Second, 2 * time.Second}},
		"503 with Retry-After": {status(503, "7"), []time.Duration{7 * time.Second, 7 * time.Second}},
		"dropped connection":   {dropConnection, []time.Duration{time.Second, 2 * time.Second}},
	} {
		t.Run(name, func(t *testing.T) {
			withoutJitter(t)
			waits := withFakeRetrySleep(t)
			logs := captureSlog(t)
			cfg, reports := reportServer(t, completedRun, func(n int, w http.ResponseWriter, _ *http.Request) {
				if n <= 2 {
					tc.fail(t, w)
				}
			})
			res, err := RunRecoveryWithTokenContext(context.Background(), cfg)
			if err != nil || res.Status != "completed" || res.Error != "" {
				t.Fatalf("result = %+v %v", res, err)
			}
			if reports.Load() != 3 || !slices.Equal(*waits, tc.want) {
				t.Fatalf("reports = %d, waits = %v, want 3 and %v", reports.Load(), *waits, tc.want)
			}
			if n := strings.Count(logs(), "the recovery is finished"); n != 1 {
				t.Fatalf("the waiting was mentioned %d times:\n%s", n, logs())
			}
		})
	}
}

// Another 4xx will not change, so it is not sent again.
func TestReport_ARefusalIsFinal(t *testing.T) {
	for _, code := range []int{400, 401, 403, 404, 409, 413} {
		waits := withFakeRetrySleep(t)
		cfg, reports := reportServer(t, completedRun, func(_ int, w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(code)
			_, _ = w.Write([]byte(`{"error":"Token is revoked"}`))
		})
		res, err := RunRecoveryWithTokenContext(context.Background(), cfg)
		var failed *CompletionReportError
		if !errors.As(err, &failed) || !strings.Contains(err.Error(), "Token is revoked") || res.Status != "completed" {
			t.Fatalf("%d: result = %+v %v", code, res, err)
		}
		if reports.Load() != 1 || len(*waits) != 0 {
			t.Fatalf("%d: reports = %d, waits = %v", code, reports.Load(), *waits)
		}
	}
}

// It gives up after about ten minutes, and says that the recovery itself is
// finished.
func TestReport_GivesUp(t *testing.T) {
	waits := withFakeRetrySleep(t)
	cfg, reports := reportServer(t, completedRun, func(_ int, w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
	})
	res, err := RunRecoveryWithTokenContext(context.Background(), cfg)
	if err == nil || res == nil || res.Status != "completed" || res.Error != "" {
		t.Fatalf("result = %+v %v", res, err)
	}
	for _, want := range []string{"the recovery itself is finished", "status: completed", "only the report to the server failed", "502"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not say %q", err, want)
		}
	}
	var total time.Duration
	for _, w := range *waits {
		total += w
	}
	if total < 9*time.Minute || total > 10*time.Minute || int(reports.Load()) != len(*waits)+1 {
		t.Fatalf("waited %s in %d waits, %d reports", total, len(*waits), reports.Load())
	}
}

// A long Retry-After does not end the attempts early: the last wait is cut to
// what is left.
func TestReport_ALongRetryAfterUsesTheWholeTime(t *testing.T) {
	for retryAfter, want := range map[string][]time.Duration{
		"300":  {5 * time.Minute, 5 * time.Minute},
		"3600": {5 * time.Minute, 5 * time.Minute}, // Longer ones are not honoured.
		"240":  {4 * time.Minute, 4 * time.Minute, 2 * time.Minute},
	} {
		withoutJitter(t)
		waits := withFakeRetrySleep(t)
		cfg, reports := reportServer(t, completedRun, func(_ int, w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Retry-After", retryAfter)
			w.WriteHeader(http.StatusTooManyRequests)
		})
		_, err := RunRecoveryWithTokenContext(context.Background(), cfg)
		var failed *CompletionReportError
		if !errors.As(err, &failed) || len(*waits) != len(want) || int(reports.Load()) != len(want)+1 {
			t.Fatalf("Retry-After %s: waits = %v, want about %v; %d reports, %v", retryAfter, *waits, want, reports.Load(), err)
		}
		for i, wait := range *waits {
			if (wait - want[i]).Abs() > 5*time.Second { // The attempts take some of it.
				t.Fatalf("Retry-After %s: waits = %v, want about %v", retryAfter, *waits, want)
			}
		}
	}
}

// Cancelling the run ends the waiting.
func TestReport_CancelEndsTheWaiting(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cfg, reports := reportServer(t, completedRun, func(_ int, w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusTooManyRequests)
		time.AfterFunc(20*time.Millisecond, cancel)
	})
	start := time.Now()
	res, err := RunRecoveryWithTokenContext(ctx, cfg)
	var failed *CompletionReportError
	if !errors.As(err, &failed) || res.Status != "completed" {
		t.Fatalf("result = %+v %v", res, err)
	}
	if took := time.Since(start); took > 10*time.Second || reports.Load() != 1 {
		t.Fatalf("took %s, %d reports", took, reports.Load())
	}
}

// A recovery that was cancelled still tries to report, once.
func TestReport_ACancelledRecoveryReportsOnce(t *testing.T) {
	for _, code := range []int{200, 503} {
		waits := withFakeRetrySleep(t)
		ctx, cancel := context.WithCancel(context.Background())
		cfg, reports := reportServer(t, func(ctx context.Context) (*RecoveryResult, error) {
			cancel()
			return &RecoveryResult{Status: "partial", FilesRestored: 1}, ctx.Err()
		}, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(code) })
		res, err := RunRecoveryWithTokenContext(ctx, cfg)
		cancel()
		if !errors.Is(err, context.Canceled) || res.Status != "partial" {
			t.Fatalf("%d: result = %+v %v", code, res, err)
		}
		if reports.Load() != 1 || len(*waits) != 0 {
			t.Fatalf("%d: reports = %d, waits = %v", code, reports.Load(), *waits)
		}
	}
}
