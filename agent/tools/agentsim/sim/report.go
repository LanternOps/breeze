package sim

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workspaceindex"
)

// ReportSchema identifies the run-report format W0c's perf workflow reads.
// Change it on any breaking change to the fields below.
const ReportSchema = "breeze.agentsim.report/v1"

type Report struct {
	Schema    string        `json:"schema"`
	RunID     string        `json:"runId"`
	StartedAt time.Time     `json:"startedAt"`
	EndedAt   time.Time     `json:"endedAt"`
	Target    string        `json:"target"`
	Config    ReportConfig  `json:"config"`
	Agents    AgentReport   `json:"agents"`
	Window    WindowReport  `json:"window"`
	Totals    TotalsReport  `json:"totals"`
	Routes    []RouteReport `json:"routes"`
	WS        WSReport      `json:"ws"`
	Commands  CommandReport `json:"commands"`
	// Ledger is omitted when the run saw no command and was to queue none.
	Ledger *LedgerReport `json:"ledger,omitempty"`
	// Reconcile is omitted when the run had no hello, replay or stored command.
	Reconcile *ReconcileReport `json:"reconcile,omitempty"`

	// Storm sections (W06): additive, omitted in plain runs.
	Timeline *TimelineReport `json:"timeline,omitempty"`
	Pool     *PoolReport     `json:"pool,omitempty"`
	Storm    *StormReport    `json:"storm,omitempty"`
}

type RetryReport struct {
	MaxRetries          int     `json:"maxRetries"`
	InitialDelaySeconds float64 `json:"initialDelaySeconds"`
	MaxDelaySeconds     float64 `json:"maxDelaySeconds"`
}

type ReportConfig struct {
	Agents            int                `json:"agents"`
	RampPerSecond     float64            `json:"rampPerSecond"`
	DurationSeconds   float64            `json:"durationSeconds"`
	WarmupSeconds     float64            `json:"warmupSeconds"`
	StartMode         StartMode          `json:"startMode"`
	WSEnabled         bool               `json:"wsEnabled"`
	AgentVersion      string             `json:"agentVersion"`
	OSType            string             `json:"osType"`
	CadenceProfile    string             `json:"cadenceProfile"`
	CadenceSeconds    map[string]float64 `json:"cadenceSeconds"`
	CommandsPerMinute float64            `json:"commandsPerMinute"`
	Retry             RetryReport        `json:"retry"`

	StormFile           string             `json:"stormFile,omitempty"`
	LegacyRetryFraction float64            `json:"legacyRetryFraction,omitempty"`
	PreW09Fraction      float64            `json:"preW09Fraction,omitempty"`
	Gates               map[string]float64 `json:"gates,omitempty"`
	Faults              *Faults            `json:"faults,omitempty"`
}

type AgentReport struct {
	Configured         int `json:"configured"`
	Started            int `json:"started"`
	OnlineAtWindowOpen int `json:"onlineAtWindowOpen"`
	EnrolledThisRun    int `json:"enrolledThisRun"`
	ReusedFromStore    int `json:"reusedFromStore"`
	Reenrolled         int `json:"reenrolled"`
	EnrollFailures     int `json:"enrollFailures"`
	Legacy             int `json:"legacy,omitempty"` // legacy-retry cohort size (ignores Retry-After)
	PreW09             int `json:"preW09,omitempty"` // #9145-pacing cohort size (no start jitter, ignores drain hints)
}

type WindowReport struct {
	Start        time.Time `json:"start"`
	End          time.Time `json:"end"`
	Seconds      float64   `json:"seconds"`
	AgentMinutes float64   `json:"agentMinutes"`
}

type TotalsReport struct {
	Requests                       uint64  `json:"requests"`
	Attempts                       uint64  `json:"attempts"`
	AllRequests                    uint64  `json:"allRequests"`
	RequestsPerAgentMinute         float64 `json:"requestsPerAgentMinute"`
	ExpectedRequestsPerAgentMinute float64 `json:"expectedRequestsPerAgentMinute"`
	DeviationPct                   float64 `json:"deviationPct"`
	Non2xx                         uint64  `json:"non2xx"`
	TransportErrors                uint64  `json:"transportErrors"`
}

type LatencyReport struct {
	Count uint64  `json:"count"`
	P50   float64 `json:"p50"`
	P95   float64 `json:"p95"`
	P99   float64 `json:"p99"`
	Max   float64 `json:"max"`
}

type RouteReport struct {
	Route                  string         `json:"route"`
	Requests               uint64         `json:"requests"`
	Attempts               uint64         `json:"attempts"`
	PerAgentMinute         float64        `json:"perAgentMinute"`
	ExpectedPerAgentMinute float64        `json:"expectedPerAgentMinute"`
	LatencyMs              LatencyReport  `json:"latencyMs"`
	Status                 map[int]uint64 `json:"status"`
	StatusTotal            map[int]uint64 `json:"statusTotal"`
	TransportErrors        uint64         `json:"transportErrors"`
}

type WSReport struct {
	Connects             uint64            `json:"connects"`
	Reconnects           uint64            `json:"reconnects"`
	ConnectFailures      uint64            `json:"connectFailures"`
	Disconnects          uint64            `json:"disconnects"`
	ControlPingsSent     uint64            `json:"controlPingsSent"`
	ControlPongsReceived uint64            `json:"controlPongsReceived"`
	FramesReceived       map[string]uint64 `json:"framesReceived"`
	ConnectLatencyMs     LatencyReport     `json:"connectLatencyMs"`
}

type CommandReport struct {
	Dispatched       uint64            `json:"dispatched"`
	DispatchFailures uint64            `json:"dispatchFailures"`
	Received         map[string]uint64 `json:"received"`
	Duplicates       uint64            `json:"duplicates"`
	Dropped          uint64            `json:"dropped"`
	ResultsSent      map[string]uint64 `json:"resultsSent"`
}

type ReconcileReport struct {
	Hellos        uint64            `json:"hellos"`
	Requests      uint64            `json:"requests"`
	Answered      uint64            `json:"answered"` // requests an answer was sent for
	Answers       map[string]uint64 `json:"answers"`  // per command, always all four states, zero included
	Resends       ResendReport      `json:"resends"`
	FailFast      uint64            `json:"failFast"` // rows the server ended as not_received; read after the run
	ResultReplays uint64            `json:"resultReplays"`
	// ReconnectToResolutionMs runs to the server's acknowledgement of the result.
	// UnresolvedAtRunEnd is how many it leaves out because none came: still owed
	// when the run ended, lost with the store, or ended by the server alone
	// (failFast, a timeout).
	ReconnectToResolutionMs LatencyReport `json:"reconnectToResolutionMs"`
	UnresolvedAtRunEnd      uint64        `json:"unresolvedAtRunEnd"`
	Store                   StoreReport   `json:"store"`
}

type ResendReport struct {
	Received uint64 `json:"received"`
	Run      uint64 `json:"run"`
	NotRun   uint64 `json:"notRun"` // ignored, a duplicate, or refused by a full queue
}

// StoreReport is modelled: nothing is written to disk. The two maxima are of
// any one agent.
type StoreReport struct {
	Agents           uint64  `json:"agents"`
	Commands         uint64  `json:"commands"`
	MaxLogBytes      int64   `json:"maxLogBytes"`
	MaxResultBytes   int64   `json:"maxResultBytes"`
	Fsyncs           uint64  `json:"fsyncs"`
	OpenFsyncs       uint64  `json:"openFsyncs"`       // of fsyncs, those that opened a store (start, restart)
	FsyncsPerCommand float64 `json:"fsyncsPerCommand"` // without openFsyncs; 0 when no command
}

// reconcileReport is nil for a run with no hello, replay or stored command.
func (r *Recorder) reconcileReport() *ReconcileReport {
	r.mu.Lock()
	defer r.mu.Unlock()
	hellos := r.recFrames["hello"]
	if hellos == 0 && r.resultReplays == 0 && r.store.Commands == 0 {
		return nil
	}
	answers := map[string]uint64{}
	for _, s := range []agentws.ReconcileState{
		agentws.ReconcileRunning, agentws.ReconcileFinished, agentws.ReconcileNeverAccepted, agentws.ReconcileIndeterminate,
	} {
		answers[string(s)] = r.recAnswers[s]
	}
	store := r.store
	if store.Commands > 0 { // never NaN, as in perAgentMinute
		store.FsyncsPerCommand = float64(store.Fsyncs-store.OpenFsyncs) / float64(store.Commands)
	}
	return &ReconcileReport{
		Hellos: hellos, Requests: r.recFrames["request"], Answered: r.recFrames["answer"], Answers: answers,
		Resends:  ResendReport{Received: r.resendsRun + r.resendsNotRun, Run: r.resendsRun, NotRun: r.resendsNotRun},
		FailFast: r.failFast, ResultReplays: r.resultReplays,
		ReconnectToResolutionMs: latencyOf(r.reconnectResolution), UnresolvedAtRunEnd: r.unresolved,
		Store: store,
	}
}

func latencyOf(h *Histogram) LatencyReport {
	return LatencyReport{Count: h.Count(), P50: h.Quantile(0.50), P95: h.Quantile(0.95), P99: h.Quantile(0.99), Max: h.MaxMs()}
}

func copyCounts[K comparable](in map[K]uint64) map[K]uint64 {
	out := make(map[K]uint64, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func perAgentMinute(n uint64, minutes float64) float64 {
	if minutes <= 0 {
		return 0 // never NaN: json.Marshal rejects it and the report would be lost
	}
	return float64(n) / minutes
}

// onlyBackedOff is true when a route was answered and every answer was one the
// agent backs off from: 404 (module not loaded), or 503/403 (see
// workspaceindex.ConfigPollBackoff).
func onlyBackedOff(counts map[int]uint64) bool {
	answered := false
	for code, c := range counts {
		if c == 0 {
			continue
		}
		if _, backsOff := workspaceindex.ConfigPollBackoff(code, 0); !backsOff {
			return false
		}
		answered = true
	}
	return answered
}

type routeSnapshot struct {
	requests, attempts, transportErrors uint64
	status, statusTotal                 map[int]uint64
	latency                             LatencyReport
}

func (r *Recorder) snapshotRoutes() map[string]routeSnapshot {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make(map[string]routeSnapshot, len(r.routes))
	for name, st := range r.routes {
		out[name] = routeSnapshot{
			requests: st.requests, attempts: st.attempts, transportErrors: st.transportErrors,
			status: copyCounts(st.status), statusTotal: copyCounts(st.statusTotal), latency: latencyOf(st.latency),
		}
	}
	return out
}

// BuildReport freezes the recorder into a report. started is how many agents
// actually began running.
// storm is nil for a plain run.
func BuildReport(rec *Recorder, cfg Config, ended time.Time, started int, storm *StormInputs) Report {
	routes := rec.snapshotRoutes()
	model := ExpectedPerAgentMinute(cfg.Cadence, onlyBackedOff(routes[RouteCrawlConfig].statusTotal))
	minutes, onlineAtOpen := rec.agentMinutes(ended)

	windowEnd := rec.WindowClose
	if ended.Before(windowEnd) {
		windowEnd = ended
	}
	seconds := windowEnd.Sub(rec.WindowOpen).Seconds()
	if seconds < 0 {
		seconds = 0
	}

	rep := Report{
		Schema: ReportSchema, RunID: rec.RunID, StartedAt: rec.Start.UTC(), EndedAt: ended.UTC(), Target: cfg.ServerURL,
		Config: ReportConfig{
			Agents: cfg.Agents, RampPerSecond: cfg.RampPerSecond, DurationSeconds: cfg.Duration.Seconds(),
			WarmupSeconds: cfg.Warmup.Seconds(), StartMode: cfg.StartMode, WSEnabled: cfg.WSEnabled,
			AgentVersion: cfg.AgentVersion, OSType: cfg.OSType, CadenceProfile: cfg.CadenceProfile, CadenceSeconds: cfg.Cadence.Seconds(),
			CommandsPerMinute: cfg.Commander.PerMinute,
			Retry:             RetryReport{MaxRetries: cfg.Retry.MaxRetries, InitialDelaySeconds: cfg.Retry.InitialDelay.Seconds(), MaxDelaySeconds: cfg.Retry.MaxDelay.Seconds()},
			StormFile:         cfg.StormPath, LegacyRetryFraction: cfg.LegacyRetryFraction, PreW09Fraction: cfg.PreW09Fraction, Gates: cfg.Gates.asMap(),
		},
		Agents: AgentReport{
			Configured: cfg.Agents, Started: started, OnlineAtWindowOpen: onlineAtOpen,
			EnrolledThisRun: int(rec.enrolled.Load()), ReusedFromStore: int(rec.reused.Load()),
			Reenrolled: int(rec.reenrolled.Load()), EnrollFailures: int(rec.enrollFailed.Load()),
			Legacy: legacyCount(&cfg), PreW09: preW09Count(&cfg),
		},
		Window: WindowReport{Start: rec.WindowOpen.UTC(), End: windowEnd.UTC(), Seconds: seconds, AgentMinutes: minutes},
	}

	names := map[string]struct{}{}
	for n := range routes {
		names[n] = struct{}{}
	}
	for n := range model {
		names[n] = struct{}{}
	}
	sorted := make([]string, 0, len(names))
	for n := range names {
		sorted = append(sorted, n)
	}
	sort.Strings(sorted)

	var expected float64
	for _, n := range sorted {
		st := routes[n]
		exp, modelled := model[n]
		rep.Routes = append(rep.Routes, RouteReport{
			Route: n, Requests: st.requests, Attempts: st.attempts,
			PerAgentMinute: perAgentMinute(st.requests, minutes), ExpectedPerAgentMinute: exp,
			LatencyMs: st.latency, Status: st.status, StatusTotal: st.statusTotal, TransportErrors: st.transportErrors,
		})
		if modelled {
			rep.Totals.Requests += st.requests
			rep.Totals.Attempts += st.attempts
			expected += exp
		}
		if n == RouteEnroll || n == RouteWSUpgrade {
			continue // once per agent / per connection, not steady-state traffic; 101 is not an error
		}
		rep.Totals.AllRequests += st.requests
		rep.Totals.TransportErrors += st.transportErrors
		for code, c := range st.status {
			if code < 200 || code >= 300 {
				rep.Totals.Non2xx += c
			}
		}
	}
	rep.Totals.RequestsPerAgentMinute = perAgentMinute(rep.Totals.Requests, minutes)
	rep.Totals.ExpectedRequestsPerAgentMinute = expected
	if expected > 0 && minutes > 0 {
		rep.Totals.DeviationPct = (rep.Totals.RequestsPerAgentMinute - expected) / expected * 100
	}

	rec.mu.Lock()
	rep.WS = WSReport{
		Connects: rec.wsConnects.Load(), Reconnects: rec.wsReconnects.Load(), ConnectFailures: rec.wsConnectFailures.Load(),
		Disconnects: rec.wsDisconnects.Load(), ControlPingsSent: rec.wsControlPings.Load(), ControlPongsReceived: rec.wsControlPongs.Load(),
		FramesReceived: copyCounts(rec.frames), ConnectLatencyMs: latencyOf(rec.wsConnectLatency),
	}
	rep.Commands = CommandReport{
		Dispatched: rec.cmdDispatched.Load(), DispatchFailures: rec.cmdDispatchFailed.Load(),
		Received: copyCounts(rec.cmdVia), Duplicates: rec.cmdDuplicates.Load(), Dropped: rec.cmdDropped.Load(),
		ResultsSent: copyCounts(rec.resVia),
	}
	rec.mu.Unlock()
	if l := rec.Ledger().Report(); l.Commands > 0 || cfg.Commander.PerMinute > 0 {
		rep.Ledger = l
		rec.setFailFast(l.Rows.NotReceived)
	}
	rep.Reconcile = rec.reconcileReport()
	if cfg.Faults != (Faults{}) {
		rep.Config.Faults = &cfg.Faults
	}

	if t := rec.Timeline(); t != nil {
		runEndS := ended.Sub(rec.Start).Seconds()
		var buckets []Bucket
		for _, b := range t.Buckets() {
			if b.T <= runEndS { // the run's own length, not the allocated tail
				buckets = append(buckets, b)
			}
		}
		rep.Timeline = &TimelineReport{StepSeconds: t.Step().Seconds(), Buckets: buckets}
	}
	if storm != nil && storm.Sampled {
		samples := storm.Samples
		if samples == nil {
			samples = []PoolSample{}
		}
		rep.Pool = &PoolReport{IntervalSeconds: cfg.ScrapeInterval.Seconds(), URL: storm.URL, Samples: samples}
	}
	if storm != nil && cfg.Storm != nil {
		rep.Storm = buildStorm(rec, cfg, ended, storm)
	}
	return rep
}

// WriteReport writes r atomically (temp file + rename).
func WriteReport(path string, r Report) error {
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".report-*.json")
	if err != nil {
		return err
	}
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	return os.Rename(tmp.Name(), path)
}
