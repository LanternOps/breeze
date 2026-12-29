package monitoring

import (
	"encoding/json"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/logging"
)

var log = logging.L("monitoring")

// Replaced in tests.
var (
	serviceCheck   = checkService
	serviceRestart = restartService
)

// SendResultsFunc is a callback that ships check results to the API.
type SendResultsFunc func(results []CheckResult)

// Monitor manages the lifecycle of service and process watches.
type Monitor struct {
	mu          sync.RWMutex
	config      MonitorConfig
	ticker      *time.Ticker
	stopCh      chan struct{}
	running     bool
	states      map[string]*watchState
	sendResults SendResultsFunc

	// afterCheck, when set by a test, runs after each watch's check and before
	// its state is updated, so a test can stop the monitor mid-pass.
	afterCheck func()

	// First-run jitter (W09, #8148): the first Start of a Monitor in this
	// process waits U(0, min(interval, 60 s)) before its immediate check, so
	// a fleet restarted together (deploy, outage recovery) does not fire every
	// device's first watch pass in the same second. firstRunDone is consumed by
	// that first Start; a later Stop/Start (config refresh) runs at once.
	firstRunJitter bool
	firstRunDone   bool
	rnd            func() float64
	after          func(time.Duration) <-chan time.Time
	loopExited     func() // test hook: called when the loop goroutine returns
}

// defaultFirstRunJitter is what New() gives a Monitor. On in production;
// monitor_firstrun_test.go's TestMain turns it off for the legacy lifecycle
// tests that expect an immediate first check.
var defaultFirstRunJitter = true

type watchState struct {
	consecutiveFailures int
	lastRestartAttempt  time.Time
	restartAttempts     int
}

// New creates a new Monitor with the given results callback.
func New(sendResults SendResultsFunc) *Monitor {
	return &Monitor{
		states:         make(map[string]*watchState),
		sendResults:    sendResults,
		firstRunJitter: defaultFirstRunJitter,
		rnd:            rand.Float64,
		after:          time.After,
	}
}

// ApplyConfig updates the monitor configuration.
// If the monitor is running, it stops and restarts with the new config.
func (m *Monitor) ApplyConfig(cfg MonitorConfig) {
	m.mu.Lock()
	wasRunning := m.running
	m.mu.Unlock()

	if wasRunning {
		m.Stop()
	}

	m.mu.Lock()
	oldWatchNames := make(map[string]bool)
	for k := range m.states {
		oldWatchNames[k] = true
	}

	m.config = cfg

	// Add new watch states, keep existing ones
	newWatchNames := make(map[string]bool)
	for _, w := range cfg.Watches {
		key := w.WatchType + ":" + w.Name
		newWatchNames[key] = true
		if _, exists := m.states[key]; !exists {
			m.states[key] = &watchState{}
		}
	}

	// Remove states for watches no longer in config
	for k := range oldWatchNames {
		if !newWatchNames[k] {
			delete(m.states, k)
		}
	}
	m.mu.Unlock()

	if len(cfg.Watches) > 0 {
		m.Start()
	}

	log.Info("applied monitoring config", "watches", len(cfg.Watches), "intervalSeconds", cfg.CheckIntervalSeconds)
}

// Start begins the monitoring loop.
func (m *Monitor) Start() {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.running {
		return
	}

	interval := m.config.CheckIntervalSeconds
	if interval < 10 {
		log.Warn("check interval below minimum, clamping to 10s", "requested", interval)
		interval = 10
	}

	m.stopCh = make(chan struct{})
	m.ticker = time.NewTicker(time.Duration(interval) * time.Second)
	m.running = true

	// Pass the stop channel and ticker into the loop goroutine so it doesn't
	// have to read the Monitor fields (which are protected by m.mu and may be
	// reassigned by a subsequent Start after Stop).
	stopCh := m.stopCh
	ticker := m.ticker

	// Only the first Start of this Monitor in the process draws a delay. The
	// flag is consumed here, under the lock, so a Stop during the wait followed
	// by a Start still counts as "already started once".
	var firstRunDelay time.Duration
	if m.firstRunJitter && !m.firstRunDone && m.rnd != nil && m.after != nil {
		spread := time.Duration(interval) * time.Second
		if spread > maxFirstRunJitter {
			spread = maxFirstRunJitter
		}
		firstRunDelay = time.Duration(m.rnd() * float64(spread))
	}
	m.firstRunDone = true

	go m.loop(stopCh, ticker, firstRunDelay)
	log.Info("monitoring started", "intervalSeconds", interval)
}

// Stop halts the monitoring loop.
func (m *Monitor) Stop() {
	m.mu.Lock()
	defer m.mu.Unlock()

	if !m.running {
		return
	}

	close(m.stopCh)
	m.ticker.Stop()
	m.running = false
	log.Info("monitoring stopped")
}

// maxFirstRunJitter caps the first-run spread so a long check interval does
// not leave a freshly started agent unmonitored for minutes.
const maxFirstRunJitter = 60 * time.Second

func (m *Monitor) loop(stopCh <-chan struct{}, ticker *time.Ticker, firstRunDelay time.Duration) {
	if m.loopExited != nil {
		defer m.loopExited()
	}

	if firstRunDelay > 0 {
		log.Info("monitoring first run delayed", "delay", firstRunDelay.String())
		select {
		case <-stopCh:
			return
		case <-m.after(firstRunDelay):
		}
		// The ticker started counting at Start; with a short interval it can
		// have a tick buffered by now, which would run a second pass straight
		// after the first. Drop it.
		select {
		case <-ticker.C:
		default:
		}
	}

	// Run an immediate check on start
	m.runChecksUntil(stopCh)

	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			m.runChecksUntil(stopCh)
		}
	}
}

func (m *Monitor) runChecks() {
	m.runChecksUntil(nil)
}

// stopped reports whether stopCh has been closed. A nil channel (runChecks
// called directly, outside the loop) is never stopped.
func stopped(stopCh <-chan struct{}) bool {
	if stopCh == nil {
		return false
	}
	select {
	case <-stopCh:
		return true
	default:
		return false
	}
}

// runChecksUntil runs one pass over the configured watches. Stop does not wait
// for an in-flight pass, and a check can take a while, so a pass may still be
// running after Stop and a following ApplyConfig have replaced the watches.
// Stop closes stopCh while holding m.mu, and the pass re-checks stopCh under
// that lock before it writes a watch state or commits to an auto-restart, so
// it cannot re-create a state the new config just removed or start a restart
// for it once stopped.
//
// Two things are not excluded, because they happen outside the lock: an
// auto-restart the pass had already committed to before Stop still runs, and
// results are checked for Stop and then sent without the lock (the send is an
// HTTP call with retries, and holding m.mu across it would block Stop). Those
// results come from checks made while the watches were still configured.
func (m *Monitor) runChecksUntil(stopCh <-chan struct{}) {
	m.mu.RLock()
	if stopped(stopCh) {
		m.mu.RUnlock()
		return
	}
	watches := make([]WatchConfig, len(m.config.Watches))
	copy(watches, m.config.Watches)
	m.mu.RUnlock()

	if len(watches) == 0 {
		return
	}

	var results []CheckResult
	var procs processList // this cycle only

	for _, w := range watches {
		var result CheckResult

		switch w.WatchType {
		case WatchTypeService:
			result = serviceCheck(w.Name)
		case WatchTypeProcess:
			result = procs.check(w.Name)
		default:
			result = CheckResult{
				WatchType: w.WatchType,
				Name:      w.Name,
				Status:    StatusError,
				Details:   map[string]any{"error": "unsupported watch type"},
			}
		}

		result.WatchType = w.WatchType
		result.Name = w.Name

		if m.afterCheck != nil {
			m.afterCheck()
		}

		// Handle auto-restart — only for services/processes that exist but are stopped,
		// not for names that couldn't be resolved (StatusNotFound / StatusError).
		if result.Status == StatusStopped && w.AutoRestart {
			attempted, _, abandoned := m.maybeAutoRestartUntil(stopCh, w, &result)
			if abandoned {
				return
			}
			result.AutoRestartAttempted = attempted
			if attempted {
				procs = processList{} // a restart changes what is running
			}
		}

		// Track consecutive failures
		m.mu.Lock()
		if stopped(stopCh) {
			m.mu.Unlock()
			return
		}
		key := w.WatchType + ":" + w.Name
		state, ok := m.states[key]
		if !ok {
			state = &watchState{}
			m.states[key] = state
		}

		if result.Status != StatusRunning {
			state.consecutiveFailures++
		} else {
			state.consecutiveFailures = 0
			state.restartAttempts = 0
		}
		m.mu.Unlock()

		results = append(results, result)
	}

	if len(results) > 0 && m.sendResults != nil && !stopped(stopCh) {
		m.sendResults(results)
	}
}

func (m *Monitor) maybeAutoRestart(w WatchConfig, result *CheckResult) (attempted, succeeded bool) {
	attempted, succeeded, _ = m.maybeAutoRestartUntil(nil, w, result)
	return attempted, succeeded
}

// maybeAutoRestartUntil decides under m.mu whether to restart. If stopCh has
// been closed it touches no state and reports abandoned.
func (m *Monitor) maybeAutoRestartUntil(stopCh <-chan struct{}, w WatchConfig, result *CheckResult) (attempted, succeeded, abandoned bool) {
	m.mu.Lock()
	if stopped(stopCh) {
		m.mu.Unlock()
		return false, false, true
	}
	key := w.WatchType + ":" + w.Name
	state, ok := m.states[key]
	if !ok {
		state = &watchState{}
		m.states[key] = state
	}

	// Check if we've exceeded max attempts
	if state.restartAttempts >= w.MaxRestartAttempts {
		m.mu.Unlock()
		return false, false, false
	}

	// Check cooldown
	cooldown := time.Duration(w.RestartCooldownSeconds) * time.Second
	if time.Since(state.lastRestartAttempt) < cooldown {
		m.mu.Unlock()
		return false, false, false
	}

	state.restartAttempts++
	state.lastRestartAttempt = time.Now()
	m.mu.Unlock()

	// Attempt restart
	var err error
	switch w.WatchType {
	case "service":
		err = serviceRestart(w.Name)
	case "process":
		err = killProcess(w.Name)
	}

	if err != nil {
		log.Warn("auto-restart failed", "watchType", w.WatchType, "name", w.Name, "error", err.Error())
		f := false
		result.AutoRestartSucceeded = &f
		return true, false, false
	}

	log.Info("auto-restart succeeded", "watchType", w.WatchType, "name", w.Name)
	t := true
	result.AutoRestartSucceeded = &t
	return true, true, false
}

// ParseMonitorConfig parses a raw config update map into MonitorConfig.
func ParseMonitorConfig(raw any) (MonitorConfig, bool) {
	var cfg MonitorConfig

	data, err := json.Marshal(raw)
	if err != nil {
		log.Warn("failed to marshal monitoring config", "error", err.Error())
		return cfg, false
	}

	if err := json.Unmarshal(data, &cfg); err != nil {
		log.Warn("failed to parse monitoring config", "error", err.Error())
		return cfg, false
	}

	// Return true even for empty watches — ApplyConfig handles stopping
	// the monitor when no watches are configured. Returning false here
	// would be indistinguishable from a parse failure.
	return cfg, true
}
