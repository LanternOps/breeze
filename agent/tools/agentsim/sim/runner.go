package sim

import (
	"context"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"
)

type deviceList struct {
	mu  sync.Mutex
	ids []string
}

func (d *deviceList) add(id string) {
	if id == "" {
		return
	}
	d.mu.Lock()
	d.ids = append(d.ids, id)
	d.mu.Unlock()
}

func (d *deviceList) snapshot() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.ids...)
}

// Run executes one simulator run and always writes its report, including
// when ctx is cancelled (Ctrl-C) before the steady window opens.
func Run(ctx context.Context, cfg Config) (Report, error) {
	if err := cfg.Validate(); err != nil {
		return Report{}, err
	}
	cfg.ServerURL = strings.TrimRight(cfg.ServerURL, "/")
	if err := checkFileLimit(cfg.Agents); err != nil {
		return Report{}, err
	}
	store, err := LoadStore(cfg.StorePath, cfg.ServerURL, cfg.HostnamePrefix)
	if err != nil {
		return Report{}, err
	}
	if missing := store.Missing(cfg.Agents); missing > 0 && cfg.EnrollmentKey == "" {
		return Report{}, fmt.Errorf("%d of %d agents are not in %s and no --enrollment-key (AGENTSIM_ENROLLMENT_KEY) was given", missing, cfg.Agents, cfg.StorePath)
	}

	start := time.Now()
	open, closeAt := cfg.SteadyWindow()
	rec := NewRecorder(start.UTC().Format("20060102T150405Z")+"-"+randomTag(), start, start.Add(open), start.Add(closeAt))
	enroller := &Enroller{
		ServerURL: cfg.ServerURL, Key: cfg.EnrollmentKey, Secret: cfg.EnrollmentSecret,
		AgentVersion: cfg.AgentVersion, OSType: cfg.OSType,
		Client: &http.Client{Timeout: cfg.RequestTimeout,
			Transport: &recordingTransport{base: http.DefaultTransport.(*http.Transport).Clone(), rec: rec}},
	}
	reenroll := func(ctx context.Context, old Identity) (Identity, error) {
		fresh, err := enroller.Enroll(ctx, old.Index, store.ReenrollHostname(old.Index))
		if err != nil {
			rec.EnrollFailed()
			return Identity{}, err
		}
		store.Put(fresh)
		rec.Reenrolled()
		return fresh, nil
	}

	runCtx, cancel := context.WithDeadline(ctx, start.Add(cfg.Duration))
	defer cancel()

	autosaveDone := make(chan struct{})
	go func() { // a crash mid-run must not lose 2,000 enrollments
		defer close(autosaveDone)
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-t.C:
				_ = store.Save(cfg.StorePath)
			}
		}
	}()

	var (
		wg      sync.WaitGroup
		started atomic.Int64
		devices deviceList
	)
	sem := make(chan struct{}, cfg.EnrollConcurrency)
	var commander *Commander
	if cfg.Commander.Email != "" && cfg.Commander.Password != "" {
		jar, _ := cookiejar.New(nil) // the login's auth-binding handshake needs the cookie back
		commander = &Commander{ServerURL: cfg.ServerURL, Cfg: cfg.Commander, Client: &http.Client{Timeout: cfg.RequestTimeout, Jar: jar},
			Rec: rec, DeviceIDs: devices.snapshot}
	}
	if commander != nil && cfg.Commander.PerMinute > 0 {
		drain := cfg.LedgerDrain
		if drain == defaultLedgerDrain {
			drain = min(drain, cfg.Duration/10)
		}
		cmdCtx, cmdCancel := context.WithDeadline(runCtx, start.Add(cfg.Duration-drain))
		defer cmdCancel()
		wg.Go(func() {
			if err := commander.Run(cmdCtx); err != nil && cmdCtx.Err() == nil {
				rec.Ledger().setCommanderError(err.Error())
			}
		})
	}
	hub := newSocketHub()
	if cfg.Storm != nil || cfg.Timeline {
		// One extra step so the bucket the run ends in exists.
		rec.EnableTimeline(cfg.TimelineStep, cfg.Duration+cfg.TimelineStep)
		wg.Add(1)
		go func() {
			defer wg.Done()
			t := time.NewTicker(cfg.TimelineStep)
			defer t.Stop()
			rec.SampleLive(time.Now())
			for {
				select {
				case <-runCtx.Done():
					return
				case now := <-t.C:
					rec.SampleLive(now)
				}
			}
		}()
	}
	var samp *PoolSampler
	if cfg.ScrapeToken != "" {
		u := cfg.ScrapeURL
		if u == "" {
			u = cfg.ServerURL + "/metrics/scrape"
		}
		// Its own client: the scrape is never counted as agent traffic.
		samp = &PoolSampler{URL: u, Token: cfg.ScrapeToken, Interval: cfg.ScrapeInterval, Start: start,
			Client: &http.Client{Timeout: scrapeTimeout}}
		wg.Add(1)
		go func() { defer wg.Done(); samp.Run(runCtx) }()
	}
	var sched *Scheduler
	if cfg.Storm != nil {
		exe := cfg.executor
		if exe == nil {
			exe = osExecutor{}
		}
		sched = &Scheduler{Scenario: *cfg.Storm, Exec: exe, Rec: rec, PreWindow: cfg.StormPreWindow,
			Internal: map[string]func(Action) int{
				ActionDropSockets: func(Action) int { return hub.CloseAll() },
				ActionDrainSockets: func(a Action) int {
					return hub.Drain(time.Duration(*a.WithinMs) * time.Millisecond)
				},
			}}
		wg.Add(1)
		go func() { defer wg.Done(); sched.Run(runCtx, start.Add(open)) }()
	}
	ramp := rate.NewLimiter(rate.Limit(cfg.RampPerSecond), 1)
	for i := 0; i < cfg.Agents; i++ {
		if ramp.Wait(runCtx) != nil {
			break
		}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id, ok := store.Get(i)
			if ok {
				rec.EnrollReused()
			} else {
				select {
				case sem <- struct{}{}:
				case <-runCtx.Done():
					return
				}
				var err error
				id, err = enroller.Enroll(runCtx, i, store.Hostname(i))
				<-sem
				if err != nil {
					rec.EnrollFailed()
					return
				}
				store.Put(id)
				rec.Enrolled()
			}
			started.Add(1)
			a := NewAgent(&cfg, rec, id, reenroll)
			a.ready = devices.add // not before: a stale identity's device has no agent
			a.hub = hub
			a.Run(runCtx)
		}(i)
	}
	<-runCtx.Done()
	wg.Wait()
	ended := time.Now()
	rec.Ledger().SetRunEnd(ended, 2*cfg.Cadence.Heartbeat)

	<-autosaveDone // a late periodic save must not overwrite the final one
	saveErr := store.Save(cfg.StorePath)
	var stormIn *StormInputs
	if sched != nil || samp != nil {
		stormIn = &StormInputs{}
		if sched != nil {
			stormIn.Steps, stormIn.Events = sched.Steps(), sched.Events()
		}
		if samp != nil {
			stormIn.Samples, stormIn.URL, stormIn.Sampled = samp.Samples(), samp.URL, true
		}
	}
	if commander != nil {
		// ctx, not runCtx, which has expired. After Ctrl-C the rows are still
		// read once, without waiting.
		joinCtx, wait := ctx, cfg.LedgerWait
		if ctx.Err() != nil {
			var cancelJoin context.CancelFunc
			joinCtx, cancelJoin = context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
			defer cancelJoin()
			wait = 0
		}
		targets, _ := rec.Ledger().joinTargets()
		if unknown, _, _ := commander.unknown(); len(targets) > 0 || len(unknown) > 0 {
			if err := commander.joinRows(joinCtx, rec.Ledger(), wait); err != nil {
				rec.Ledger().setJoinError(err.Error())
			}
		}
	}
	report := BuildReport(rec, cfg, ended, int(started.Load()), stormIn)
	if err := WriteReport(cfg.ReportPath, report); err != nil {
		return report, fmt.Errorf("write report: %w", err)
	}
	if saveErr != nil {
		return report, fmt.Errorf("save token store: %w", saveErr)
	}
	return report, nil
}
