package sim

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/heartbeat"
	"github.com/breeze-rmm/agent/internal/httputil"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	agentws "github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workspaceindex"
)

// simulatedUptime is added to run time for the heartbeat's uptime field.
const simulatedUptime = 72 * time.Hour

// socket is the agent WebSocket session (ws.go).
type socket interface {
	Run(ctx context.Context)
	Connected() bool
	SendResult(r agentws.CommandResult) error
}

// Agent is one simulated device.
type Agent struct {
	cfg      *Config
	rec      *Recorder
	payloads *Payloads
	client   *http.Client
	reenroll func(context.Context, Identity) (Identity, error)
	started  time.Time
	ws       socket
	hub      *socketHub // nil = not registered (no drop-sockets action)
	// ready, when set, is told the device id once the server knows the agent.
	ready func(deviceID string)

	mu sync.Mutex
	id Identity

	rngMu sync.Mutex
	rng   *rand.Rand

	commands chan queuedCommand
	// unifiWake carries a heartbeat's unifi_collectors_assigned hint to the
	// idle unifi loop; one pending signal at most.
	unifiWake chan struct{}
	// intakeMu makes one step of deciding a command and queueing it, so a
	// restart cannot fall between them.
	intakeMu sync.Mutex
	store    *commandStore
	seen     map[string]struct{} // commands the store does not track
	inflight sync.WaitGroup
	resends  *resultResender

	// proc ends when the current process does: at the run's end or a restart.
	// Under mu.
	runCtx  context.Context
	proc    context.Context
	endProc context.CancelFunc
}

// queuedCommand is an accepted command and the transport that delivered it.
type queuedCommand struct {
	agentws.Command
	via string // "ws" or "http"
}

// NewAgent builds one agent. reenroll, when set, replaces an identity the
// server rejects with 401 on its first heartbeat (a re-created stack).
func NewAgent(cfg *Config, rec *Recorder, id Identity, reenroll func(context.Context, Identity) (Identity, error)) *Agent {
	seed := uint64(id.Index) + 1
	a := &Agent{
		cfg: cfg, rec: rec, id: id, reenroll: reenroll,
		client:    newAgentHTTPClient(rec, cfg.RequestTimeout),
		rng:       rand.New(rand.NewPCG(seed, 0x5eed)),
		commands:  make(chan queuedCommand, 16),
		unifiWake: make(chan struct{}, 1),
		store:     newCommandStore(),
		seen:      map[string]struct{}{},
		runCtx:    context.Background(),
	}
	a.startProcess()
	if isLegacy(cfg, id.Index) {
		a.client.Transport = &stripRetryAfter{base: a.client.Transport}
	}
	a.payloads = NewPayloads(cfg, rand.New(rand.NewPCG(seed, 0xfeed)))
	a.resends = newResultResender(func() float64 { return cfg.wsPaceScale }, rand.New(rand.NewPCG(seed, 0x7e5e)))
	if cfg.WSEnabled {
		a.ws = newWSSession(a)
	}
	return a
}

// startProcess begins the life of one agent process, ending the one before.
func (a *Agent) startProcess() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.endProc != nil {
		a.endProc()
	}
	a.proc, a.endProc = context.WithCancel(a.runCtx)
}

func (a *Agent) process() context.Context {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.proc
}

func (a *Agent) runEnded() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.runCtx.Err() != nil
}

// legacyCount is how many agents (the lowest indexes) are in the legacy-retry cohort.
func legacyCount(cfg *Config) int {
	return int(math.Round(cfg.LegacyRetryFraction * float64(cfg.Agents)))
}

func isLegacy(cfg *Config, index int) bool { return index < legacyCount(cfg) }

// preW09Count is how many agents (the lowest indexes) run the #9145 reconnect
// policy: no start jitter, 1-5 s after any server close, drain hints ignored.
func preW09Count(cfg *Config) int {
	return int(math.Round(cfg.PreW09Fraction * float64(cfg.Agents)))
}

func isPreW09(cfg *Config, index int) bool { return index < preW09Count(cfg) }

// newAgentHTTPClient clones http.DefaultTransport per agent, as heartbeat.go
// newHeartbeatHTTPClient does, so each simulated agent holds its own
// keep-alive connection the way a real one does.
func newAgentHTTPClient(rec *Recorder, timeout time.Duration) *http.Client {
	base := http.DefaultTransport.(*http.Transport).Clone()
	return &http.Client{Timeout: timeout, Transport: &recordingTransport{base: base, rec: rec}}
}

func (a *Agent) identity() Identity {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.id
}

// randDuration is uniform in [0, max).
func (a *Agent) randDuration(max time.Duration) time.Duration {
	if max <= 0 {
		return 0
	}
	a.rngMu.Lock()
	defer a.rngMu.Unlock()
	return time.Duration(a.rng.Int64N(int64(max)))
}

// jitter is d ± frac·d, the way the agent's reconnect and poll loops compute it.
func (a *Agent) jitter(d time.Duration, frac float64) time.Duration {
	a.rngMu.Lock()
	f := a.rng.Float64()
	a.rngMu.Unlock()
	out := d + time.Duration(float64(d)*frac*(f*2-1))
	if out < 0 {
		return d
	}
	return out
}

func (a *Agent) agentPath(action string) string {
	return "/api/v1/agents/" + a.identity().AgentID + "/" + action
}

// workspacePath is the workspace-index request path the real agent sends: the
// default endpoint base carries the agent ID (#12690).
func (a *Agent) workspacePath(action string) string {
	return workspaceindex.DefaultEndpointBase + "/" + url.PathEscape(a.identity().AgentID) + "/" + action
}

// send is one agent HTTP call through the agent's own retry wrapper.
func (a *Agent) send(ctx context.Context, method, path string, payload any) (*http.Response, []byte, error) {
	return a.sendFrom(ctx, "", method, path, payload)
}

// sendFrom is send that also names the agent's session, as a heartbeat does.
func (a *Agent) sendFrom(ctx context.Context, session, method, path string, payload any) (*http.Response, []byte, error) {
	headers := http.Header{"Authorization": {"Bearer " + a.identity().AuthToken}}
	if session != "" {
		headers.Set(agentws.AgentSessionHeader, session)
	}
	var body []byte
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return nil, nil, err
		}
		body = b
		headers.Set("Content-Type", "application/json")
	}
	resp, err := httputil.Do(withLogicalRequest(ctx), a.client, method, a.cfg.ServerURL+path, body, headers, a.cfg.Retry)
	a.recordOutcome(ctx, RouteKey(method, path), resp, err)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	return resp, data, err
}

// recordOutcome records one logical request's final result, unless the run's
// own context cut it off (run end is not a failure, as in recordingTransport).
func (a *Agent) recordOutcome(ctx context.Context, route string, resp *http.Response, err error) {
	if ctx.Err() != nil {
		return
	}
	a.rec.ObserveOutcome(route, time.Now(), outcomeOfResult(route, resp, err))
}

// outcomeOfResult is outcomeOK for what httputil.Do returned. Do reports a
// retryable status (503) as an error with no response, so the status is read
// back from that error; otherwise crawl-config's 503 would count as a failure.
func outcomeOfResult(route string, resp *http.Response, err error) bool {
	if resp != nil {
		return outcomeOK(route, resp.StatusCode, err)
	}
	if rse, ok := finalRetryableStatus(err); ok {
		return outcomeOK(route, rse.StatusCode, nil)
	}
	return outcomeOK(route, 0, err)
}

// finalRetryableStatus returns err as the retryable-status answer httputil.Do
// ended on. It does not search the chain: Do wraps an earlier 503 into a later
// transport or context error, and that is not the server's final answer.
func finalRetryableStatus(err error) (*httputil.RetryableStatusError, bool) {
	rse, ok := err.(*httputil.RetryableStatusError) //nolint:errorlint // direct match on purpose, see above
	return rse, ok
}

func (a *Agent) sendAsync(ctx context.Context, method, action string, payload any) {
	path := a.agentPath(action)
	a.inflight.Add(1)
	go func() {
		defer a.inflight.Done()
		_, _, _ = a.send(ctx, method, path, payload)
	}()
}

// Run drives the agent until ctx ends.
func (a *Agent) Run(ctx context.Context) {
	a.started = time.Now()
	a.mu.Lock()
	a.runCtx = ctx
	a.mu.Unlock()
	a.startProcess()
	index := a.identity().Index
	a.rec.AgentOnline(index, a.started)
	defer func() {
		ended := time.Now()
		a.inflight.Wait()
		a.resends.stop()
		a.settle(ended)
		a.rec.AgentOffline(index, time.Now())
	}()

	// heartbeat.go Start(): the first beat waits a random fraction of one
	// interval — the per-agent start jitter that spreads a fleet's phases.
	if !sleepCtx(ctx, a.randDuration(a.cfg.Cadence.Heartbeat)) {
		return
	}
	if !a.firstHeartbeat(ctx) {
		return
	}
	if a.ready != nil {
		a.ready(a.identity().DeviceID)
	}
	if a.cfg.StartMode == StartCold {
		a.sendInventoryBatch(ctx)
	}

	var loops sync.WaitGroup
	start := func(f func(context.Context)) {
		loops.Add(1)
		go func() { defer loops.Done(); f(ctx) }()
	}
	start(a.commandWorker)
	start(a.unifiLoop)
	start(a.crawlConfigLoop)
	start(a.processSampleLoop)
	if a.ws != nil {
		start(a.ws.Run)
	}
	a.tickLoop(ctx)
	loops.Wait()
	for queued := true; queued; { // the run ended: what was still queued is cut off
		select {
		case cmd := <-a.commands:
			a.rec.Ledger().cutOff(cmd.ID)
		default:
			queued = false
		}
	}
}

// firstHeartbeat validates a stored identity: a 401 means the stack no longer
// knows this device, so it is re-enrolled once instead of 401-ing all run.
func (a *Agent) firstHeartbeat(ctx context.Context) bool {
	if a.heartbeat(ctx) == http.StatusUnauthorized && a.reenroll != nil {
		fresh, err := a.reenroll(ctx, a.identity())
		if err != nil {
			return false
		}
		a.mu.Lock()
		a.id = fresh
		a.mu.Unlock()
		a.heartbeat(ctx)
	}
	return ctx.Err() == nil
}

// heartbeat sends one beat and queues any commands in the response.
func (a *Agent) heartbeat(ctx context.Context) int {
	payload := a.payloads.Heartbeat(a.identity(), simulatedUptime+time.Since(a.started))
	sent, session := time.Now(), a.store.session()
	resp, body, err := a.sendFrom(ctx, session, http.MethodPost, a.agentPath("heartbeat"), payload)
	if _, answered := finalRetryableStatus(err); answered || err == nil {
		a.rec.Ledger().Heartbeat(a.identity().DeviceID, sent)
	}
	if err != nil {
		return 0
	}
	if resp.StatusCode == http.StatusOK {
		a.rec.HeartbeatOK(a.identity().Index, time.Now())
		var hr heartbeat.HeartbeatResponse
		if json.Unmarshal(body, &hr) == nil {
			if unifiHint(hr.ConfigUpdate) {
				select {
				case a.unifiWake <- struct{}{}:
				default:
				}
			}
			for _, c := range hr.Commands {
				a.enqueue(agentws.Command{ID: c.ID, Type: c.Type, Payload: c.Payload}, "http", session)
			}
		}
	}
	return resp.StatusCode
}

func (a *Agent) tickLoop(ctx context.Context) {
	g := newGates(a.cfg.Cadence, a.cfg.StartMode, time.Now(), a.randDuration)
	ticker := time.NewTicker(a.cfg.Cadence.Heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			a.heartbeat(ctx)
			now := time.Now() // read AFTER the beat returns, as heartbeat.go Start() does
			if g.inventory.due(now) {
				a.sendInventoryBatch(ctx)
			}
			if g.eventlogs.due(now) {
				a.sendAsync(ctx, http.MethodPut, "eventlogs", a.payloads.EventLogs(now))
			}
			if g.security.due(now) {
				a.sendAsync(ctx, http.MethodPut, "security/status", a.payloads.Security(a.identity()))
			}
			if g.sessions.due(now) {
				a.sendAsync(ctx, http.MethodPut, "sessions", a.payloads.Sessions(now))
			}
			if g.posture.due(now) {
				a.sendAsync(ctx, http.MethodPut, "management/posture", a.payloads.Posture(now))
			}
		}
	}
}

// sendInventoryBatch is heartbeat.go sendInventory(): concurrent PUTs.
func (a *Agent) sendInventoryBatch(ctx context.Context) {
	now := time.Now()
	id := a.identity()
	a.sendAsync(ctx, http.MethodPut, "software", a.payloads.Software(now))
	a.sendAsync(ctx, http.MethodPut, "disks", a.payloads.Disks())
	a.sendAsync(ctx, http.MethodPut, "network", a.payloads.Network(id))
	a.sendAsync(ctx, http.MethodPut, "connections", a.payloads.Connections(id))
	a.sendAsync(ctx, http.MethodPut, "registry-state", a.payloads.RegistryState())
	a.sendAsync(ctx, http.MethodPut, "config-state", a.payloads.ConfigState())
}

// periodic runs f on its own ticker, as the agent's independent loops do.
// Warm agents start at a random phase.
func (a *Agent) periodic(ctx context.Context, period time.Duration, f func()) {
	if period <= 0 {
		return
	}
	if a.cfg.StartMode == StartWarm && !sleepCtx(ctx, a.randDuration(period)) {
		return
	}
	t := time.NewTicker(period)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			f()
		}
	}
}

// unifiHint is heartbeat.go applyConfigUpdate's unifi_collectors_assigned
// check: only a true bool counts, under either key spelling.
func unifiHint(update map[string]any) bool {
	raw, ok := update["unifi_collectors_assigned"]
	if !ok {
		raw, ok = update["unifiCollectorsAssigned"]
	}
	assigned, isBool := raw.(bool)
	return ok && isBool && assigned
}

// fetchUnifi is unifi/collector.go fetchConfigs: one plain GET, no retry
// wrapper. It returns how many collectors the server listed.
func (a *Agent) fetchUnifi(ctx context.Context) (collectors int, ok bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.cfg.ServerURL+a.agentPath("unifi-collectors"), nil)
	if err != nil {
		return 0, false
	}
	req.Header.Set("Authorization", "Bearer "+a.identity().AuthToken)
	resp, err := a.client.Do(req)
	a.recordOutcome(ctx, RouteUnifi, resp, err)
	if err != nil {
		return 0, false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, resp.Body)
		return 0, false
	}
	var out struct {
		Collectors []json.RawMessage `json:"collectors"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&out) != nil {
		return 0, false
	}
	return len(out.Collectors), true
}

func (a *Agent) unifiLoop(ctx context.Context) {
	c := a.cfg.Cadence
	if c.UnifiIdle <= 0 { // legacy: a fixed ticker
		a.periodic(ctx, c.UnifiPoll, func() { a.fetchUnifi(ctx) })
		return
	}
	if c.UnifiPoll <= 0 {
		return
	}
	// unifi/collector_schedule.go: the first fetch comes one active interval
	// after a start; a warm agent is at a random phase of the idle interval.
	// Idle after an empty list (±25 %), active (UnifiPoll) while collectors
	// exist, and a heartbeat hint ends an idle wait early, at most once per
	// UnifiPoll.
	wait := c.UnifiPoll
	if a.cfg.StartMode == StartWarm {
		wait = a.randDuration(c.UnifiIdle)
	}
	var last time.Time
	idle := false
	for {
		deadline := time.Now().Add(wait)
		for waiting := true; waiting; {
			timer := time.NewTimer(time.Until(deadline))
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
				waiting = false
			case <-a.unifiWake:
				timer.Stop()
				if idle && time.Since(last) >= c.UnifiPoll {
					waiting = false
				}
			}
		}
		n, ok := a.fetchUnifi(ctx)
		last = time.Now()
		// collector.go: a failed fetch leaves the idle state as it was. The
		// real loop also honours a Retry-After on the failure; the sim does not.
		if ok {
			idle = n == 0
		}
		if idle {
			wait = a.jitter(c.UnifiIdle, 0.25)
		} else {
			wait = c.UnifiPoll
		}
	}
}

func (a *Agent) processSampleLoop(ctx context.Context) {
	a.periodic(ctx, a.cfg.Cadence.ProcessSample, func() {
		_, _, _ = a.send(ctx, http.MethodPost, a.agentPath("process-sample"), a.payloads.ProcessSample(time.Now()))
	})
}

func (a *Agent) crawlConfigLoop(ctx context.Context) {
	period := a.cfg.Cadence.CrawlConfig
	if period <= 0 {
		return
	}
	fromServer := a.cfg.Cadence.CrawlConfigFromServer
	phase := period
	if fromServer && a.cfg.Cadence.CrawlConfigServer > 0 {
		phase = a.cfg.Cadence.CrawlConfigServer
	}
	wait := a.randDuration(phase)
	for {
		if !sleepCtx(ctx, wait) {
			return
		}
		resp, body, err := a.send(ctx, http.MethodGet, a.workspacePath("crawl-config"), nil)
		// 404 (module absent), 503 and 403 back off exactly as the agent's
		// loop does; the wait comes from the agent package itself. httputil.Do
		// returns a retryable 503 as an error once its retries are spent.
		status, hint := 0, time.Duration(0)
		if err == nil {
			status, hint = resp.StatusCode, workspaceindex.ConfigPollRetryAfter(resp.Header)
		} else if rse, ok := finalRetryableStatus(err); ok {
			// Known gap: httputil.Do caps this hint at 300 s and retries a 503
			// before returning it, so the sim's 503 wait honours a shorter
			// Retry-After than the agent's client does (which reads it up to 6 h),
			// and reads "Retry-After: 0" as no hint (30-60 min) where the agent
			// reads it as the one-minute floor.
			status, hint = rse.StatusCode, rse.RetryAfter
		}
		if backoff, ok := workspaceindex.ConfigPollBackoff(status, hint); ok {
			wait = backoff
			continue
		}
		next := period
		if fromServer && err == nil && resp.StatusCode == http.StatusOK {
			// loop.go: nextFetch = now + jitterPollInterval(config.PollIntervalSeconds),
			// where a value <= 0 means the 60 s default. A body that does not
			// decode makes FetchConfig fail; the sim treats that as the default too.
			var cfg struct {
				PollIntervalSeconds int `json:"pollIntervalSeconds"`
			}
			if json.Unmarshal(body, &cfg) == nil && cfg.PollIntervalSeconds > 0 {
				next = time.Duration(cfg.PollIntervalSeconds) * time.Second
			}
		}
		wait = a.jitter(next, 0.10)
	}
}

// enqueue takes in one delivered command. session is the one the transport that
// carried it announced: a delivery to a process that is gone reaches nobody.
func (a *Agent) enqueue(cmd agentws.Command, via, session string) {
	ledger, deviceID := a.rec.Ledger(), a.identity().DeviceID
	if cmd.RedeliveryOf == "" && a.fault(a.cfg.Faults.DropCommand) {
		ledger.commandDropped(cmd.ID, deviceID)
		return
	}
	a.intakeMu.Lock()
	decision := a.store.intake(session, cmd)
	if decision == intakeUntracked {
		decision = a.intakeUntracked(cmd)
	}
	var refusal *conclusion
	if decision == intakeStale {
		ledger.undelivered(cmd.ID, deviceID)
	} else {
		ledger.Delivered(cmd.ID, deviceID)
	}
	if decision == intakeRun {
		a.rec.CommandReceived(via)
		select {
		case a.commands <- queuedCommand{cmd, via}:
			a.seen[cmd.ID] = struct{}{}
			ledger.Accepted(cmd.ID)
		default:
			a.rec.CommandDropped()
			if tracked(cmd.ID, cmd.Type) {
				ledger.Accepted(cmd.ID) // recorded before the pool is asked, spec §4.2
				refusal = a.conclude(queuedCommand{cmd, via}, "failed", 1, "command rejected, worker pool full")
			}
		}
	}
	a.intakeMu.Unlock()

	if cmd.RedeliveryOf != "" && decision != intakeStale {
		a.rec.ReconcileFrame("resend")
		a.rec.ResendHandled(decision == intakeRun && refusal == nil)
	}
	switch {
	case refusal != nil:
		a.handOff(refusal)
	case decision == intakeReplay:
		a.rec.CommandDuplicate()
		a.sendStored(cmd.ID)
	case decision == intakeDuplicate:
		a.rec.CommandDuplicate()
	}
}

// intakeUntracked de-duplicates a command the store does not track, in memory;
// the caller holds intakeMu.
func (a *Agent) intakeUntracked(cmd agentws.Command) intakeDecision {
	if _, dup := a.seen[cmd.ID]; dup {
		return intakeDuplicate
	}
	if len(a.seen) > 1024 {
		a.seen = map[string]struct{}{}
	}
	return intakeRun
}

func (a *Agent) commandWorker(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case cmd := <-a.commands:
			a.rec.Ledger().ExecutionStarted(cmd.ID)
			if !sleepCtx(ctx, a.cfg.CommandDelay) {
				a.rec.Ledger().cutOff(cmd.ID)
				return
			}
			if reinstall := a.fault(a.cfg.Faults.Reinstall); reinstall || a.fault(a.cfg.Faults.Kill) {
				a.restart(reinstall)
				continue
			}
			a.handOff(a.conclude(cmd, "completed", 0, ""))
		}
	}
}

// conclusion is a command's terminal result and the process that produced it.
type conclusion struct {
	cmd     queuedCommand
	res     agentws.CommandResult
	stored  bool // kept until the server acknowledges it
	proc    context.Context
	session string
}

// conclude stores a command's terminal result, before anyone is sent it.
func (a *Agent) conclude(cmd queuedCommand, status string, exitCode int, errText string) *conclusion {
	c := &conclusion{cmd: cmd, proc: a.process(), session: a.store.session(), res: agentws.CommandResult{
		Type: "command_result", CommandID: cmd.ID, Status: status, ExitCode: exitCode, Stdout: "agentsim", Error: errText}}
	c.stored = a.store.finish(c.res)
	a.rec.Ledger().ResultStored(cmd.ID, status, errText)
	return c
}

// handOff sends a result as heartbeat.go does: one for a command from the
// socket is answered there and also posted over REST; one from a heartbeat goes
// over REST, with the socket as the fallback.
func (a *Agent) handOff(c *conclusion) {
	id := c.cmd.ID
	if a.fault(a.cfg.Faults.DropResult) {
		a.rec.Ledger().resultDropped(id)
		return
	}
	if c.cmd.via == "ws" && c.proc.Err() == nil {
		a.sendOnSocket(c.res)
	}
	if sessionBound(c.cmd.Type) {
		return
	}
	a.inflight.Go(func() {
		if !a.submit(c.proc, c.session, c.cmd.via, c.res) && c.cmd.via != "ws" && c.proc.Err() == nil {
			a.sendOnSocket(c.res)
		}
		if !c.stored && a.runEnded() {
			a.rec.Ledger().cutOff(id) // it may have been cut with the run, and nothing keeps it
		}
	})
}

// submit posts a result over REST and reports whether the server answered for it.
func (a *Agent) submit(ctx context.Context, session, via string, res agentws.CommandResult) bool {
	resp, body, err := a.send(ctx, http.MethodPost, a.agentPath("commands/"+res.CommandID+"/result"),
		tools.CommandResult{Status: res.Status, ExitCode: res.ExitCode, Stdout: res.Stdout, Error: res.Error})
	if err != nil {
		return false
	}
	switch {
	case resp.StatusCode < 300:
		a.rec.CommandResultSent("http")
	case resp.StatusCode == http.StatusNotFound && via == "http" && strings.Contains(string(body), "Command not found"):
		// heartbeat.go: every command from a heartbeat has a row, so it is gone.
	default:
		return false
	}
	a.acknowledged(session, res.CommandID)
	return true
}

// acknowledged settles a stored result the server has answered for.
func (a *Agent) acknowledged(session, id string) {
	if since, open := a.store.ack(session, id); open {
		a.rec.ReconnectResolved(time.Since(since))
	}
}

func (a *Agent) connected() bool { return a.ws != nil && a.ws.Connected() }

func (a *Agent) sendOnSocket(res agentws.CommandResult) bool {
	if !a.connected() || a.ws.SendResult(res) != nil {
		return false
	}
	a.rec.CommandResultSent("ws")
	return true
}

// sendStored sends the stored result of id once more, on the socket. It returns
// the result's size, 0 if there was none to send.
func (a *Agent) sendStored(id string) int64 {
	res := a.store.result(id)
	if res == nil {
		return 0
	}
	if a.connected() && a.fault(a.cfg.Faults.DropResult) {
		a.rec.Ledger().resultDropped(id)
	} else if a.sendOnSocket(*res) {
		a.rec.ResultReplayed()
	}
	return jsonSize(res)
}

// runEndGrace: a result ready later than this before the end of the run may not
// have had time to arrive. Anything the agent owed for longer is judged by its row.
const runEndGrace = 5 * time.Second

// settle hands the ledger what the store still holds when the run ends.
func (a *Agent) settle(ended time.Time) {
	held, unresolved := a.store.close()
	for _, h := range held {
		a.rec.Ledger().heldAtRunEnd(h.id, ended.Sub(h.readyAt) < runEndGrace)
	}
	a.rec.ReconnectUnresolved(unresolved)
	a.rec.CommandStore(a.store.use())
}
