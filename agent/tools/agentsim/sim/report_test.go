package sim

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func sum(m map[string]float64) float64 {
	var s float64
	for _, v := range m {
		s += v
	}
	return s
}

// The documented mix (plan §"Open item 2"): 1 heartbeat + 2 UniFi polls + 1/3
// process sample + security and sessions every 5.5 min + posture, event logs
// and the six-PUT inventory batch every 15.5 min = 4.213, and 5.213 with
// crawl-config. A tick-gated stream fires on tick n or n+1 about equally
// often (the agent reads `now` after the heartbeat returns), so its mean
// interval is period + tick/2.
func TestExpectedMixMatchesTheLegacyAgentCadences(t *testing.T) {
	leg, _ := CadenceForProfile(ProfileLegacy)
	absent := sum(ExpectedPerAgentMinute(leg, true))
	present := sum(ExpectedPerAgentMinute(leg, false))
	if math.Abs(absent-4.2131) > 0.001 || math.Abs(present-5.2131) > 0.001 {
		t.Fatalf("legacy expected mix = %.4f (crawl-config absent) / %.4f (present), want 4.2131 / 5.2131", absent, present)
	}
}

// #13617: a current agent polls UniFi every 15 min when idle (1/15 per minute
// instead of 2) and crawl-config every 300 s (0.2 instead of 1).
func TestExpectedMixMatchesTheCurrentAgentCadences(t *testing.T) {
	m := ExpectedPerAgentMinute(DefaultCadence(), false)
	if math.Abs(m[RouteUnifi]-1.0/15) > 1e-9 || math.Abs(m[RouteCrawlConfig]-0.2) > 1e-9 {
		t.Errorf("unifi = %.4f, crawl-config = %.4f, want 0.0667 / 0.2", m[RouteUnifi], m[RouteCrawlConfig])
	}
	absent := sum(ExpectedPerAgentMinute(DefaultCadence(), true))
	present := sum(m)
	if math.Abs(absent-2.2798) > 0.001 || math.Abs(present-2.4798) > 0.001 {
		t.Fatalf("current expected mix = %.4f (crawl-config absent) / %.4f (present), want 2.2798 / 2.4798", absent, present)
	}
}

func TestBuildReportRatesAndDeviation(t *testing.T) {
	t0 := time.Now()
	rec := NewRecorder("run-1", t0, t0, t0.Add(10*time.Minute))
	rec.AgentOnline(0, t0)
	rec.AgentOnline(1, t0)
	for i := 0; i < 20; i++ { // 2 agents × 10 min × 1/min
		rec.ObserveHTTP(RouteHeartbeat, true, t0.Add(time.Duration(i)*time.Second), 20*time.Millisecond, 200, nil)
	}
	rec.ObserveHTTP(RouteCrawlConfig, true, t0, time.Millisecond, 404, nil)
	cfg := validConfig()
	cfg.CadenceProfile = ProfileLegacy
	cfg.Cadence, _ = CadenceForProfile(ProfileLegacy)
	r := BuildReport(rec, cfg, t0.Add(10*time.Minute), 2, nil)
	if r.Config.CadenceProfile != ProfileLegacy {
		t.Fatalf("report cadenceProfile = %q, want legacy", r.Config.CadenceProfile)
	}

	if r.Schema != ReportSchema || r.Window.AgentMinutes != 20 {
		t.Fatalf("schema %q agent-minutes %.2f", r.Schema, r.Window.AgentMinutes)
	}
	var hb *RouteReport
	for i := range r.Routes {
		if r.Routes[i].Route == RouteHeartbeat {
			hb = &r.Routes[i]
		}
	}
	if hb == nil || hb.PerAgentMinute != 1 || hb.ExpectedPerAgentMinute != 1 || hb.Status[200] != 20 {
		t.Fatalf("heartbeat route report wrong: %+v", hb)
	}
	// crawl-config only ever 404'd, so the model expects 0 from it.
	if math.Abs(r.Totals.ExpectedRequestsPerAgentMinute-4.2131) > 0.001 {
		t.Fatalf("expected total %.4f, want 4.2131", r.Totals.ExpectedRequestsPerAgentMinute)
	}
	if r.Totals.Non2xx != 1 {
		t.Fatalf("non2xx = %d, want the one 404", r.Totals.Non2xx)
	}
}

// A loaded-but-disabled workspace module answers 503 and the agent backs off
// from it, so the model must expect no crawl-config traffic then either.
func TestBuildReportExpectsNoCrawlConfigWhenOnlyBackOffAnswers(t *testing.T) {
	t0 := time.Now()
	rec := NewRecorder("run-503", t0, t0, t0.Add(10*time.Minute))
	rec.AgentOnline(0, t0)
	rec.ObserveHTTP(RouteCrawlConfig, true, t0, time.Millisecond, 503, nil)
	cfg := validConfig()
	cfg.CadenceProfile = ProfileLegacy
	cfg.Cadence, _ = CadenceForProfile(ProfileLegacy)
	r := BuildReport(rec, cfg, t0.Add(10*time.Minute), 1, nil)
	if math.Abs(r.Totals.ExpectedRequestsPerAgentMinute-4.2131) > 0.001 {
		t.Fatalf("expected total %.4f, want 4.2131", r.Totals.ExpectedRequestsPerAgentMinute)
	}
	// The default profile is a current agent: the same run expects 2.2798.
	r = BuildReport(rec, validConfig(), t0.Add(10*time.Minute), 1, nil)
	if r.Config.CadenceProfile != ProfileCurrent || math.Abs(r.Totals.ExpectedRequestsPerAgentMinute-2.2798) > 0.001 {
		t.Fatalf("default profile %q expected total %.4f, want current / 2.2798", r.Config.CadenceProfile, r.Totals.ExpectedRequestsPerAgentMinute)
	}
}

func TestBuildReportWithNoAgentMinutesHasZeroRates(t *testing.T) {
	t0 := time.Now()
	rec := NewRecorder("run-2", t0, t0.Add(time.Hour), t0.Add(2*time.Hour)) // window never opened
	rec.AgentOnline(0, t0)
	r := BuildReport(rec, validConfig(), t0.Add(time.Minute), 1, nil)
	if r.Window.AgentMinutes != 0 || r.Totals.RequestsPerAgentMinute != 0 || r.Totals.DeviationPct != 0 {
		t.Fatalf("empty window must report zeros, got %+v", r.Totals)
	}
	path := filepath.Join(t.TempDir(), "nested", "report.json")
	if err := WriteReport(path, r); err != nil {
		t.Fatalf("an empty-window report must still serialise: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var back Report
	if err := json.Unmarshal(data, &back); err != nil || back.RunID != "run-2" {
		t.Fatalf("round trip: %v %+v", err, back)
	}
}

// A stream disabled with --cadence must not be expected by the model.
func TestExpectedMixIsZeroForDisabledCurrentStreams(t *testing.T) {
	c := DefaultCadence()
	c.UnifiPoll, c.CrawlConfig = 0, 0
	m := ExpectedPerAgentMinute(c, false)
	if m[RouteUnifi] != 0 || m[RouteCrawlConfig] != 0 {
		t.Errorf("disabled unifi/crawl-config expected %.4f / %.4f, want 0", m[RouteUnifi], m[RouteCrawlConfig])
	}
}
