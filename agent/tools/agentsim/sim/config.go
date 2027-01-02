// Package sim drives N simulated Breeze agents against a real stack. See
// load-tests/agentsim/README.md.
package sim

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/httputil"
)

// StartMode selects how a simulated agent begins.
type StartMode string

const (
	// StartWarm models an agent that has been running for hours: no startup
	// inventory fan-out, and every periodic stream starts at a random phase.
	StartWarm StartMode = "warm"
	// StartCold replays a fresh service start: the inventory batch fires after
	// the first heartbeat and the zero-stamped gates fire on the first tick, as
	// heartbeat.go Start() does.
	StartCold StartMode = "cold"
)

// Cadence profiles. ProfileCurrent is what agents poll like today and is the
// default; ProfileLegacy keeps the cadences of agents older than v0.123.0 so a
// run can still be made with them (#13617).
const (
	ProfileCurrent = "current"
	ProfileLegacy  = "legacy"
)

// Cadence is every periodic interval the simulator drives. Zero disables a
// stream (except Heartbeat, which drives the tick loop).
type Cadence struct {
	Heartbeat time.Duration
	// UnifiPoll is the unifi-collectors interval while the agent has
	// collectors (and the first fetch of a cold start). With UnifiIdle zero it
	// is the only interval, fixed, as in agents older than v0.123.0.
	UnifiPoll time.Duration
	// UnifiIdle > 0 is the interval, ±25 % jitter, after a fetch that returned
	// no collectors. A true unifi_collectors_assigned hint on a heartbeat ends
	// the wait early, at most once per UnifiPoll.
	UnifiIdle time.Duration
	// CrawlConfig is the fixed crawl-config interval (±10 %), or, with
	// CrawlConfigFromServer, the fallback used when a 200 carries no valid
	// pollIntervalSeconds (the agent's own default is 60 s).
	CrawlConfig time.Duration
	// CrawlConfigFromServer waits the server's pollIntervalSeconds after a 200.
	CrawlConfigFromServer bool
	// CrawlConfigServer is the interval the server is expected to return; the
	// request-rate model uses it because the model is computed, not observed.
	CrawlConfigServer time.Duration
	ProcessSample     time.Duration
	Security          time.Duration
	Sessions          time.Duration
	Inventory         time.Duration
	Posture           time.Duration
	EventLogs         time.Duration
	WSPing            time.Duration
}

// DefaultCadence mirrors the real agent at this commit (ProfileCurrent).
func DefaultCadence() Cadence {
	return Cadence{
		Heartbeat:             time.Duration(config.DefaultHeartbeatIntervalSeconds) * time.Second,
		UnifiPoll:             30 * time.Second,  // internal/unifi/collector_schedule.go ActiveFetchInterval
		UnifiIdle:             15 * time.Minute,  // IdleFetchInterval, ±25 %; the sim has no collectors
		CrawlConfig:           60 * time.Second,  // internal/workspaceindex/loop.go jitterPollInterval fallback
		CrawlConfigFromServer: true,              // loop.go: nextFetch = now + jitter(config.PollIntervalSeconds)
		CrawlConfigServer:     300 * time.Second, // ee/workspace/src/routes/agent.ts POLL_INTERVAL_SECONDS
		ProcessSample:         time.Duration(config.Default().ProcessSampleIntervalSeconds) * time.Second,
		Security:              5 * time.Minute,  // heartbeat.go Start(): shouldSendSecurity
		Sessions:              5 * time.Minute,  // shouldSendSessions
		Inventory:             15 * time.Minute, // shouldSendInventory -> sendInventory()
		Posture:               15 * time.Minute, // shouldSendPosture
		EventLogs:             15 * time.Minute, // collectors/eventlogs.go intervalMinutes default
		WSPing:                54 * time.Second, // internal/websocket/client.go pingPeriod
	}
}

// CadenceForProfile returns the cadences of a named profile.
func CadenceForProfile(profile string) (Cadence, bool) {
	switch profile {
	case ProfileCurrent:
		return DefaultCadence(), true
	case ProfileLegacy:
		c := DefaultCadence()
		// Before v0.123.0: a fixed 30 s UniFi ticker (collector.go) and a fixed
		// 60 s ±10 % crawl-config poll that ignored the server's interval.
		c.UnifiIdle = 0
		c.CrawlConfigFromServer = false
		c.CrawlConfigServer = 0
		return c, true
	}
	return Cadence{}, false
}

// CadenceProfileNames lists the names --cadence-profile accepts.
func CadenceProfileNames() []string { return []string{ProfileCurrent, ProfileLegacy} }

// CadenceNames lists the names --cadence accepts, in report order.
func CadenceNames() []string {
	return []string{"heartbeat", "unifi", "unifi-idle", "crawl-config", "crawl-config-server", "process-sample", "security",
		"sessions", "inventory", "posture", "eventlogs", "ws-ping"}
}

func (c *Cadence) field(name string) *time.Duration {
	switch name {
	case "heartbeat":
		return &c.Heartbeat
	case "unifi":
		return &c.UnifiPoll
	case "unifi-idle":
		return &c.UnifiIdle
	case "crawl-config":
		return &c.CrawlConfig
	case "crawl-config-server":
		return &c.CrawlConfigServer
	case "process-sample":
		return &c.ProcessSample
	case "security":
		return &c.Security
	case "sessions":
		return &c.Sessions
	case "inventory":
		return &c.Inventory
	case "posture":
		return &c.Posture
	case "eventlogs":
		return &c.EventLogs
	case "ws-ping":
		return &c.WSPing
	}
	return nil
}

// Set overrides one named cadence.
func (c *Cadence) Set(name string, d time.Duration) error {
	f := c.field(name)
	if f == nil {
		return fmt.Errorf("unknown cadence %q (known: %s)", name, strings.Join(CadenceNames(), ", "))
	}
	*f = d
	return nil
}

// Seconds renders the cadence for the run report.
func (c Cadence) Seconds() map[string]float64 {
	out := make(map[string]float64, len(CadenceNames()))
	for _, n := range CadenceNames() {
		out[n] = c.field(n).Seconds()
	}
	return out
}

// ParseCadenceOverrides applies "name=duration,name=duration".
func ParseCadenceOverrides(spec string, c *Cadence) error {
	if strings.TrimSpace(spec) == "" {
		return nil
	}
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		name, value, ok := strings.Cut(part, "=")
		if !ok {
			return fmt.Errorf("cadence override %q: want name=duration", part)
		}
		d, err := time.ParseDuration(strings.TrimSpace(value))
		if err != nil {
			return fmt.Errorf("cadence override %q: %w", part, err)
		}
		if d < 0 {
			return fmt.Errorf("cadence override %q: negative duration", part)
		}
		if err := c.Set(strings.TrimSpace(name), d); err != nil {
			return err
		}
	}
	return nil
}

// CommanderConfig drives the optional admin-side command dispatcher.
type CommanderConfig struct {
	PerMinute   float64
	Email       string
	Password    string
	CommandType string
}

// Config is one simulator run.
type Config struct {
	ServerURL         string // stack base URL; the simulator appends /api/v1
	EnrollmentKey     string
	EnrollmentSecret  string
	Agents            int
	RampPerSecond     float64
	EnrollConcurrency int
	Duration          time.Duration // whole run, from the first agent start
	Warmup            time.Duration // after the ramp, before the steady window opens
	StorePath         string
	ReportPath        string
	HostnamePrefix    string
	AgentVersion      string
	OSType            string
	StartMode         StartMode
	WSEnabled         bool
	Cadence           Cadence
	CadenceProfile    string // ProfileCurrent (default) or ProfileLegacy; Cadence is built from it, then overridden
	Retry             httputil.RetryConfig
	RequestTimeout    time.Duration
	CommandDelay      time.Duration
	Commander         CommanderConfig

	// Storm scenarios (W06). Storm nil = a plain run: no timeline, pool or
	// storm sections in the report.
	Storm          *Scenario
	StormPath      string        // for the report
	StormPreWindow time.Duration // baseline window before each event (60 s; tests shorten it)
	Timeline       bool          // per-step timeline without a storm
	TimelineStep   time.Duration
	// Pool sampler: scrape /metrics/scrape when ScrapeToken is set
	// (METRICS_SCRAPE_TOKEN, never a flag). ScrapeURL overrides ServerURL+/metrics/scrape.
	ScrapeURL      string
	ScrapeToken    string
	ScrapeInterval time.Duration
	// Gates are opt-in pass/fail thresholds; zero = not evaluated. The
	// consuming waves (W04/W08/W09) own the values: there are no defaults.
	Gates Gates
	// LegacyRetryFraction of agents ignore Retry-After (agents older than v0.64.3).
	LegacyRetryFraction float64
	// PreW09Fraction of agents pace reconnects like the #9145 agent: no start
	// jitter, U(1 s, 5 s) after a server close, drain hints ignored,
	// Retry-After honoured. Agents older than #9145 are not modelled.
	PreW09Fraction float64

	// Faults are injected command, result and process faults (faults.go).
	Faults Faults
	// LedgerDrain: the commander stops this long before the run ends, so the last
	// commands can finish. The default is capped at a tenth of the run.
	LedgerDrain time.Duration
	// LedgerWait: after the run, keep re-reading rows still sent for up to this
	// long, so the server's timeouts can end them.
	LedgerWait time.Duration

	wsPaceScale float64 // tests only: scales every reconnect wait; 0 = 1

	executor Executor // tests only; nil = osExecutor
}

// Gates are the optional storm pass/fail thresholds. A zero field is off.
type Gates struct {
	HeartbeatP95 time.Duration // max of the storm and recovery phase p95
	PoolRecovery time.Duration // pool back to max (effective == permits, not wedged) after the end
	MaxGap       time.Duration // longest time one agent went without a successful heartbeat
	PoolMinRatio float64       // minimum effective/permits over the event
	LostPct      float64       // logical requests lost after retries, percent
}

const defaultLedgerDrain = 30 * time.Second

// DefaultConfig is the smoke-test shape: 20 agents for 3 minutes.
func DefaultConfig() Config {
	return Config{
		Agents:            20,
		RampPerSecond:     5,
		EnrollConcurrency: 8,
		Duration:          3 * time.Minute,
		Warmup:            90 * time.Second,
		StorePath:         ".agentsim/tokens.json",
		ReportPath:        ".agentsim/report.json",
		HostnamePrefix:    "agentsim",
		AgentVersion:      "dev-agentsim", // the API never offers dev-* versions an upgrade
		OSType:            "linux",
		StartMode:         StartWarm,
		WSEnabled:         true,
		Cadence:           DefaultCadence(),
		CadenceProfile:    ProfileCurrent,
		Retry:             httputil.DefaultRetryConfig(),
		RequestTimeout:    30 * time.Second, // heartbeat.go newHeartbeatHTTPClient
		CommandDelay:      250 * time.Millisecond,
		Commander:         CommanderConfig{CommandType: "refresh_inventory"},
		StormPreWindow:    preWindow,
		TimelineStep:      time.Second,
		ScrapeInterval:    5 * time.Second,
		LedgerDrain:       defaultLedgerDrain,
	}
}

var hostnamePrefixRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

// SteadyWindow is when the measured window opens and closes, from run start.
func (c Config) SteadyWindow() (open, closeAt time.Duration) {
	ramp := time.Duration(float64(c.Agents) / c.RampPerSecond * float64(time.Second))
	return ramp + c.Warmup, c.Duration
}

// commanderDrain is how long before the end of the run the commander stops.
func (c Config) commanderDrain() time.Duration {
	if c.LedgerDrain == defaultLedgerDrain {
		return min(c.LedgerDrain, c.Duration/10)
	}
	return c.LedgerDrain
}

// Validate reports every invalid field at once.
func (c Config) Validate() error {
	var errs []error
	u, err := url.Parse(c.ServerURL)
	switch {
	case err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "":
		errs = append(errs, fmt.Errorf("--server must be an http(s) URL, got %q", c.ServerURL))
	case u.Path != "" && u.Path != "/":
		errs = append(errs, fmt.Errorf("--server is the stack base URL without a path (the simulator appends /api/v1), got %q", c.ServerURL))
	}
	if c.Agents < 1 {
		errs = append(errs, errors.New("--agents must be at least 1"))
	}
	if c.RampPerSecond <= 0 {
		errs = append(errs, errors.New("--ramp must be above 0 agents per second"))
	}
	if c.EnrollConcurrency < 1 {
		errs = append(errs, errors.New("--enroll-concurrency must be at least 1"))
	}
	if c.Duration <= 0 || c.Warmup < 0 {
		errs = append(errs, errors.New("--duration must be positive and --warmup not negative"))
	}
	if c.StorePath == "" || c.ReportPath == "" {
		errs = append(errs, errors.New("--store and --report are required"))
	}
	if c.OSType != "linux" && c.OSType != "windows" && c.OSType != "macos" {
		errs = append(errs, fmt.Errorf("--os must be linux, windows or macos, got %q", c.OSType))
	}
	if c.StartMode != StartWarm && c.StartMode != StartCold {
		errs = append(errs, fmt.Errorf("--start must be warm or cold, got %q", c.StartMode))
	}
	if !hostnamePrefixRe.MatchString(c.HostnamePrefix) {
		errs = append(errs, fmt.Errorf("--hostname-prefix must match %s, got %q", hostnamePrefixRe, c.HostnamePrefix))
	}
	if _, ok := CadenceForProfile(c.CadenceProfile); !ok {
		errs = append(errs, fmt.Errorf("--cadence-profile must be one of %s, got %q", strings.Join(CadenceProfileNames(), ", "), c.CadenceProfile))
	}
	if c.Cadence.Heartbeat <= 0 {
		errs = append(errs, errors.New("the heartbeat cadence cannot be disabled: it drives the tick loop every gated stream hangs off"))
	}
	if c.Commander.PerMinute < 0 {
		errs = append(errs, errors.New("--commands-per-minute cannot be negative"))
	}
	if c.Commander.PerMinute > 0 && (c.Commander.Email == "" || c.Commander.Password == "") {
		errs = append(errs, errors.New("--commands-per-minute needs --admin-email and --admin-password (or AGENTSIM_ADMIN_EMAIL / AGENTSIM_ADMIN_PASSWORD)"))
	}
	if c.RampPerSecond > 0 && c.Duration > 0 {
		if open, closeAt := c.SteadyWindow(); open >= closeAt {
			errs = append(errs, fmt.Errorf("--duration %s leaves no steady window: the ramp plus --warmup takes %s", closeAt, open))
		} else if c.Storm != nil {
			if err := c.Storm.FitsWindow(closeAt - open); err != nil {
				errs = append(errs, fmt.Errorf("--storm does not fit this run (raise --duration): %w", err))
			}
		}
	}
	if (c.Storm != nil || c.Timeline) && c.TimelineStep <= 0 {
		errs = append(errs, errors.New("the timeline step must be positive"))
	}
	if c.Storm != nil && c.StormPreWindow <= 0 {
		errs = append(errs, errors.New("the storm pre window must be positive"))
	}
	if c.LegacyRetryFraction < 0 || c.LegacyRetryFraction > 1 {
		errs = append(errs, fmt.Errorf("--legacy-retry-fraction must be in [0,1], got %v", c.LegacyRetryFraction))
	}
	if c.PreW09Fraction < 0 || c.PreW09Fraction > 1 {
		errs = append(errs, fmt.Errorf("--pre-w09-fraction must be in [0,1], got %v", c.PreW09Fraction))
	}
	if c.ScrapeToken != "" {
		if c.ScrapeInterval < time.Second {
			errs = append(errs, fmt.Errorf("--scrape-interval must be at least 1s, got %s", c.ScrapeInterval))
		}
		if c.ScrapeURL != "" {
			if u, err := url.Parse(c.ScrapeURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				errs = append(errs, fmt.Errorf("--scrape-url must be an http(s) URL, got %q", c.ScrapeURL))
			}
		}
	}
	for name, f := range map[string]float64{"--fault-drop-command": c.Faults.DropCommand, "--fault-drop-result": c.Faults.DropResult, "--fault-kill": c.Faults.Kill, "--fault-reinstall": c.Faults.Reinstall} {
		if f < 0 || f > 1 {
			errs = append(errs, fmt.Errorf("%s must be in [0,1], got %v", name, f))
		}
	}
	if c.LedgerDrain < 0 || c.LedgerWait < 0 {
		errs = append(errs, errors.New("--ledger-drain and --ledger-wait cannot be negative"))
	}
	if c.LedgerDrain != defaultLedgerDrain && c.LedgerDrain >= c.Duration {
		errs = append(errs, errors.New("--ledger-drain must be shorter than --duration"))
	}
	g := c.Gates
	if g.HeartbeatP95 < 0 || g.PoolRecovery < 0 || g.MaxGap < 0 || g.PoolMinRatio < 0 || g.PoolMinRatio > 1 || g.LostPct < 0 || g.LostPct > 100 {
		errs = append(errs, errors.New("gate thresholds cannot be negative; --gate-pool-min-ratio is in [0,1] and --gate-lost-pct in [0,100]"))
	}
	return errors.Join(errs...)
}
