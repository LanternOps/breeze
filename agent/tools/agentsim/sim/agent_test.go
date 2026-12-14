package sim

import (
	"context"
	"net/http"
	"slices"
	"testing"
	"time"
)

func TestAgentDrivesEverySteadyStateStream(t *testing.T) {
	f := newFakeAPI(t)
	cfg := testConfig(f, t.TempDir())
	id := f.preEnroll(0)
	ctx, cancel := context.WithTimeout(context.Background(), 2500*ms)
	defer cancel()
	NewAgent(&cfg, newTestRecorder(), id, nil).Run(ctx)

	for _, route := range append([]string{RouteHeartbeat, RouteUnifi, RouteProcessSample, RouteSecurity,
		RouteSessions, RoutePosture, RouteEventLogs}, InventoryBatchRoutes...) {
		if f.count(route) == 0 {
			t.Errorf("%s was never sent", route)
		}
	}
	if got := f.count(RouteCrawlConfig); got != 1 {
		t.Errorf("crawl-config 404 must back off for 6 h: got %d requests, want 1", got)
	}
	// #12690: like the real agent, the sim puts its agent ID in the workspace
	// path; the ID-less path is a 401 on a server with Workspace enabled.
	if got, want := f.crawlConfigPaths(), []string{"/api/v1/workspace/agent/" + id.AgentID + "/crawl-config"}; !slices.Equal(got, want) {
		t.Errorf("crawl-config paths = %q, want %q", got, want)
	}
	if hb := f.count(RouteHeartbeat); hb < 15 || hb > 27 {
		t.Errorf("heartbeats at 100 ms over ~2.4 s: got %d, want 15..27", hb)
	}
	if u := f.count(RouteUnifi); u < 30 || u > 52 {
		t.Errorf("unifi polls at 50 ms over ~2.5 s: got %d, want 30..52", u)
	}
}

// #12713: the real agent backs off 30-60 min on a 503 or 403 from crawl-config;
// the simulator must not keep polling at its 100 ms test cadence.
func TestCrawlConfigBacksOffOnUnavailable(t *testing.T) {
	for _, status := range []int{503, 403} {
		f := newFakeAPI(t)
		f.mu.Lock()
		f.crawlStatus = status
		f.mu.Unlock()
		cfg := testConfig(f, t.TempDir())
		id := f.preEnroll(0)
		ctx, cancel := context.WithTimeout(context.Background(), 1500*ms)
		NewAgent(&cfg, newTestRecorder(), id, nil).Run(ctx)
		cancel()
		if got := f.count(RouteCrawlConfig); got != 1 {
			t.Errorf("crawl-config %d must back off: got %d requests, want 1", status, got)
		}
	}
}

func TestAgentReenrollsWhenTheStoredTokenIs401(t *testing.T) {
	f := newFakeAPI(t)
	cfg := testConfig(f, t.TempDir())
	cfg.WSEnabled = false
	stale := Identity{Index: 0, Hostname: "agentsim-test00-00000", AgentID: "gone", AuthToken: "brz_gone"}
	fresh := f.preEnroll(0)
	calls := 0
	reenroll := func(_ context.Context, old Identity) (Identity, error) {
		calls++
		if old.AgentID != "gone" {
			t.Errorf("re-enroll got %+v", old)
		}
		return fresh, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 700*ms)
	defer cancel()
	a := NewAgent(&cfg, newTestRecorder(), stale, reenroll)
	a.Run(ctx)
	if calls != 1 || a.identity().AgentID != fresh.AgentID {
		t.Fatalf("re-enroll calls %d, identity %s, want 1 call and %s", calls, a.identity().AgentID, fresh.AgentID)
	}
	if f.count(RouteHeartbeat) < 3 {
		t.Fatalf("the fresh identity must keep heartbeating, got %d beats", f.count(RouteHeartbeat))
	}
}

// A heartbeat cut off by the run ending is not a lost heartbeat: the error
// budget counts only failures the server or network caused.
func TestCancelledHeartbeatIsNotLost(t *testing.T) {
	f := newFakeAPI(t)
	hold := make(chan struct{})
	f.setHoldHeartbeat(hold)
	t.Cleanup(func() { close(hold) }) // registered after newFakeAPI: runs before srv.Close
	cfg := testConfig(f, t.TempDir())
	cfg.WSEnabled = false
	cfg.Cadence = Cadence{Heartbeat: 50 * ms}
	id := f.preEnroll(0)
	rec := newTestRecorder()
	rec.EnableTimeline(time.Second, time.Minute)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { NewAgent(&cfg, rec, id, nil).Run(ctx); close(done) }()
	eventually(t, 2*time.Second, func() bool { return f.count(RouteHeartbeat) >= 1 }, "no heartbeat reached the fake")
	cancel()
	<-done
	for i, b := range rec.timeline.Buckets() {
		if b.HeartbeatsLost != 0 || b.RequestsLost != 0 {
			t.Fatalf("bucket %d: a heartbeat cancelled by the run end was counted as lost: %+v", i, b)
		}
	}
}

// A heartbeat that fails after the agent's own retries is lost.
func TestRefusedHeartbeatIsLost(t *testing.T) {
	f := newFakeAPI(t)
	cfg := testConfig(f, t.TempDir())
	cfg.WSEnabled = false
	cfg.Cadence = Cadence{Heartbeat: 50 * ms}
	id := Identity{Index: 0, AgentID: "unknown", AuthToken: "brz_nope"} // 401 on every beat
	rec := newTestRecorder()
	rec.EnableTimeline(time.Second, time.Minute)
	ctx, cancel := context.WithTimeout(context.Background(), 300*ms)
	defer cancel()
	NewAgent(&cfg, rec, id, nil).Run(ctx)
	var lost uint64
	for _, b := range rec.timeline.Buckets() {
		lost += b.HeartbeatsLost
	}
	if lost == 0 {
		t.Fatal("401 heartbeats must count as lost")
	}
}

func TestHeartbeatCommandIsAnsweredOverHTTPWithoutASocket(t *testing.T) {
	f := newFakeAPI(t)
	cfg := testConfig(f, t.TempDir())
	cfg.WSEnabled = false
	id := f.preEnroll(0)
	f.queueHeartbeatCommand(id.AgentID, "c-http")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go NewAgent(&cfg, newTestRecorder(), id, nil).Run(ctx)
	eventually(t, 1500*ms, func() bool { return f.result("c-http") == "http" }, "heartbeat-delivered command never got an HTTP result")
}

func setCrawlOK(f *fakeAPI, body string) {
	f.mu.Lock()
	f.crawlStatus, f.crawlBody = http.StatusOK, body
	f.mu.Unlock()
}

func runFor(t *testing.T, cfg Config, f *fakeAPI, d time.Duration) {
	t.Helper()
	id := f.preEnroll(0)
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	NewAgent(&cfg, newTestRecorder(), id, nil).Run(ctx)
}

// #13617: a current agent waits the pollIntervalSeconds the server returned
// after a 200, not its own fallback interval.
func TestCrawlConfigHonoursTheServerInterval(t *testing.T) {
	f := newFakeAPI(t)
	setCrawlOK(f, `{"enabled":true,"pollIntervalSeconds":1,"sources":[]}`)
	cfg := testConfig(f, t.TempDir())
	cfg.Cadence.CrawlConfigFromServer = true
	cfg.Cadence.CrawlConfig = 50 * ms
	cfg.Cadence.CrawlConfigServer = time.Second
	runFor(t, cfg, f, 2500*ms)
	if got := f.count(RouteCrawlConfig); got < 2 || got > 4 {
		t.Errorf("crawl-config with a 1 s server interval over 2.4 s: got %d requests, want 2..4 (fallback 50 ms would be ~48)", got)
	}
}

// The agent's own default (workspaceindex jitterPollInterval) applies when the
// field is absent, zero, negative, mistyped or the body is not JSON.
func TestCrawlConfigFallsBackWhenTheIntervalIsAbsentOrInvalid(t *testing.T) {
	for name, body := range map[string]string{
		"absent": `{"enabled":true}`, "zero": `{"pollIntervalSeconds":0}`,
		"negative": `{"pollIntervalSeconds":-5}`, "not json": `<html>`, "wrong type": `{"pollIntervalSeconds":"300"}`,
	} {
		f := newFakeAPI(t)
		setCrawlOK(f, body)
		cfg := testConfig(f, t.TempDir())
		cfg.Cadence.CrawlConfigFromServer = true
		cfg.Cadence.CrawlConfig = 50 * ms
		cfg.Cadence.CrawlConfigServer = 50 * ms
		runFor(t, cfg, f, 1500*ms)
		if got := f.count(RouteCrawlConfig); got < 10 {
			t.Errorf("%s: crawl-config must fall back to the 50 ms default: got %d requests, want >= 10", name, got)
		}
	}
}

// The legacy profile ignores what the server returns.
func TestLegacyCrawlConfigIgnoresTheServerInterval(t *testing.T) {
	f := newFakeAPI(t)
	setCrawlOK(f, `{"pollIntervalSeconds":300}`)
	cfg := testConfig(f, t.TempDir())
	cfg.Cadence.CrawlConfig = 50 * ms
	runFor(t, cfg, f, 1500*ms)
	if got := f.count(RouteCrawlConfig); got < 10 {
		t.Errorf("legacy crawl-config polls on its fixed interval: got %d requests, want >= 10", got)
	}
}

func idleUnifiConfig(t *testing.T, f *fakeAPI) Config {
	cfg := testConfig(f, t.TempDir())
	cfg.StartMode = StartCold
	cfg.Cadence.UnifiPoll = 50 * ms // first fetch, active interval and minimum gap between wakes
	cfg.Cadence.UnifiIdle = 10 * time.Second
	return cfg
}

// An agent with no collectors fetches once, then idles.
func TestUnifiIdlesAfterAnEmptyList(t *testing.T) {
	f := newFakeAPI(t)
	runFor(t, idleUnifiConfig(t, f), f, 1200*ms)
	if got := f.count(RouteUnifi); got != 1 {
		t.Errorf("idle unifi loop: got %d fetches in 1.1 s, want 1", got)
	}
}

// A true unifi_collectors_assigned hint on a heartbeat wakes the idle loop.
func TestUnifiWakesOnTheHeartbeatHint(t *testing.T) {
	f := newFakeAPI(t)
	f.mu.Lock()
	f.unifiHint = true
	f.mu.Unlock()
	runFor(t, idleUnifiConfig(t, f), f, 1200*ms)
	if got := f.count(RouteUnifi); got < 4 {
		t.Errorf("hinted unifi loop: got %d fetches in 1.1 s, want >= 4 (one per wake, at most every 50 ms)", got)
	}
}

// With collectors configured the loop stays on the active interval.
func TestUnifiStaysActiveWhileCollectorsExist(t *testing.T) {
	f := newFakeAPI(t)
	f.mu.Lock()
	f.unifiCollectors = 1
	f.mu.Unlock()
	runFor(t, idleUnifiConfig(t, f), f, 1200*ms)
	if got := f.count(RouteUnifi); got < 10 {
		t.Errorf("active unifi loop: got %d fetches in 1.1 s, want >= 10", got)
	}
}
