package hwhealth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"runtime"
	"sort"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/collectors"
)

type Options struct {
	DataDir       string
	ExtraToolDirs []string
	Sources       []Source
	Now           func() time.Time
}

type Collector struct {
	mu               sync.Mutex
	flight           sync.Mutex
	config           Config
	revision         uint64
	cancel           context.CancelFunc
	disabledReported bool
	dir              string
	now              func() time.Time
	sources          []Source
	detect           map[Kind]*detection
	breakers         map[Kind]*breaker
	refused          map[Kind]string
	state            diskState
	cache            map[string]smartCacheEntry
	budget           time.Duration
}

func New(opts Options) *Collector {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	c := &Collector{
		dir:      opts.DataDir,
		now:      opts.Now,
		config:   Config{true, 10 * time.Minute, time.Hour},
		detect:   map[Kind]*detection{},
		breakers: map[Kind]*breaker{},
		refused:  map[Kind]string{},
		cache:    map[string]smartCacheEntry{},
		budget:   4 * time.Minute,
	}
	var recovered error
	c.state, recovered = loadState(c.dir, opts.Now())
	if recovered != nil {
		slog.Warn("hardware state unreadable; quarantined and sequence re-seeded", "error", recovered, "sequence", c.state.Sequence)
	}
	if e := readJSON(filepath.Join(c.dir, "hwhealth_smart_cache.json"), &c.cache); e != nil {
		slog.Warn("hardware SMART cache discarded", "error", e)
		c.cache = map[string]smartCacheEntry{}
	}
	if c.cache == nil {
		c.cache = map[string]smartCacheEntry{}
	}
	c.sources = append([]Source{}, opts.Sources...)
	if opts.Sources == nil && (runtime.GOOS == "windows" || runtime.GOOS == "linux") {
		c.sources = []Source{
			newStorcli("storcli", opts.ExtraToolDirs, runTool),
			newStorcli("perccli", opts.ExtraToolDirs, runTool),
			newMDADM(opts.ExtraToolDirs, runTool, c.state.MDMembers),
			newStorageSpaces(c.state.SpacesMembers),
			newWinPD(c.state.SpacesMembers),
			newSMART(opts.ExtraToolDirs, runTool, opts.Now),
		}
		c.sources = append(c.sources, remainingSources(opts.ExtraToolDirs)...)
		c.sources = append(c.sources, newBMC("ipmi", opts.ExtraToolDirs, runTool), newBMC("racadm", opts.ExtraToolDirs, runTool), newBMC("hponcfg", opts.ExtraToolDirs, runTool))
	}
	for _, s := range c.sources {
		c.detect[s.Name()] = &detection{}
		c.breakers[s.Name()] = &breaker{}
	}
	return c
}

// logRefusal logs a tool that is not used, once per change of reason. Only Run
// calls it, under c.flight.
func (c *Collector) logRefusal(k Kind, reason string) {
	if c.refused[k] == reason {
		return
	}
	c.refused[k] = reason
	if reason != "" {
		slog.Warn("hardware tool not used", "source", string(k), "reason", reason)
	}
}

func (c *Collector) ApplyConfig(cfg Config) {
	if cfg.PollInterval < 5*time.Minute || cfg.PollInterval > 60*time.Minute || cfg.DiskHealthInterval < 15*time.Minute || cfg.DiskHealthInterval > 1440*time.Minute {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if cfg == c.config {
		return
	}
	c.config = cfg
	c.revision++
	c.disabledReported = false
	if c.cancel != nil {
		c.cancel()
	}
}

// The parent `collectors` package does not import `hwhealth`; its exported panic guard is
// safe to consume without an import cycle. Only heartbeat imports both packages.
// `Options.Sources` non-nil empty deliberately disables real probes in tests; nil selects
// platform defaults.

func (c *Collector) Run(parent context.Context, tiers []Tier) (*Snapshot, error) {
	if !c.flight.TryLock() {
		return nil, nil
	}
	defer c.flight.Unlock()
	ctx, cancel := context.WithTimeout(parent, c.budget)
	defer cancel()
	c.mu.Lock()
	cfg, revision := c.config, c.revision
	c.cancel = cancel
	disabledReported := c.disabledReported
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.cancel = nil
		c.mu.Unlock()
	}()
	if !cfg.Enabled && disabledReported {
		return nil, nil
	}
	now := c.now().UTC()
	snapshot := &Snapshot{
		SnapshotID:                uuid.NewString(),
		CollectedAt:               now,
		PollIntervalMinutes:       int(cfg.PollInterval / time.Minute),
		DiskHealthIntervalMinutes: int(cfg.DiskHealthInterval / time.Minute),
		TiersRun:                  []string{},
		Sources:                   []SourceReport{},
		Components:                []Component{},
	}
	requested := map[Tier]bool{}
	for _, t := range tiers {
		if t == TierRAID || t == TierDisk {
			requested[t] = true
		}
	}
	available := map[Kind]Availability{}
	anyAvailable := false
	if cfg.Enabled {
		for _, s := range c.sources {
			if ctx.Err() != nil {
				available[s.Name()] = Availability{Available: true}
				anyAvailable = true
				continue
			}
			available[s.Name()] = c.detect[s.Name()].get(now, func() Availability { return s.Detect(ctx) })
			a := available[s.Name()]
			anyAvailable = anyAvailable || a.Available || a.Refused != ""
			c.logRefusal(s.Name(), a.Refused)
		}
	}
	// Broadcom precedence (storcli > perccli > MegaCli; any of them supersedes omreport)
	// is chosen from cached availability, never from collection success, so a failing or
	// backing-off winner does not hand the controller to a loser. After a budget-skipped
	// detection the sentinel Available:true is not evidence of an installed winner.
	superseded := map[Kind]Kind{}
	if ctx.Err() == nil {
		superseded = broadcomSuperseded(available)
	}
	noTools := cfg.Enabled && !anyAvailable
	if noTools && !c.state.LastNone.IsZero() && now.Sub(c.state.LastNone) < 24*time.Hour {
		return nil, nil
	}
	if !cfg.Enabled {
		snapshot.TiersRun = []string{"disabled"}
	} else if noTools {
		snapshot.TiersRun = []string{"none"}
	}
	order := append([]Source{}, c.sources...)
	for i, s := range order {
		if s.Name() == c.state.Next {
			order = append(append([]Source{}, order[i:]...), order[:i]...)
			break
		}
	}
	order = orderBMC(order)
	// BMC in-band probes (ipmitool/racadm/hponcfg) run at most once per 24h,
	// gated on the RAID tier being requested. bmcAnswered stops the IPMI ->
	// Dell -> HPE fallback the moment one adapter reports facts, so only one
	// BMC component is ever produced per cycle.
	bmcDue := c.state.BMCLastRun.IsZero() || now.Sub(c.state.BMCLastRun) >= 24*time.Hour
	bmcStarted, bmcAnswered, bmcGateFailed := false, false, false
	ranTiers := map[Tier]bool{}
	next := Kind("")
	for _, s := range order {
		k := s.Name()
		a := available[k]
		report := SourceReport{Source: k, Path: a.Path, ToolVersion: a.Version}
		if !cfg.Enabled {
			report.Status = "disabled"
			snapshot.Sources = append(snapshot.Sources, report)
			continue
		}
		if isBMCSource(k) && (!requested[TierRAID] || !bmcDue) {
			continue
		}
		if winner, ok := superseded[k]; ok && a.Refused != "" {
			// Another tool reads the same controller, so nothing goes
			// unmonitored; still say why this one is not used.
			report.Status = "superseded"
			report.Warnings = []string{"superseded by " + string(winner), a.Refused}
			snapshot.Sources = append(snapshot.Sources, report)
			continue
		}
		if a.Refused != "" && (!isBMCSource(k) || !bmcAnswered) {
			// Reported as a failure rather than as "not installed": the tool is
			// there, and what it would have monitored is not being monitored.
			if requested[s.Tier()] {
				ranTiers[s.Tier()] = true
				report.Status = "failed"
				report.Error = a.Refused
				snapshot.Sources = append(snapshot.Sources, report)
			}
			continue
		}
		if !a.Available {
			report.Status = "unavailable"
			snapshot.Sources = append(snapshot.Sources, report)
			continue
		}
		if winner, ok := superseded[k]; ok {
			report.Status = "superseded"
			report.Warnings = []string{"superseded by " + string(winner)}
			snapshot.Sources = append(snapshot.Sources, report)
			continue
		}
		if isBMCSource(k) && bmcAnswered {
			report.Status = "superseded"
			snapshot.Sources = append(snapshot.Sources, report)
			continue
		}
		if !requested[s.Tier()] {
			continue
		}
		ranTiers[s.Tier()] = true
		b := c.breakers[k]
		if b.blocked(now) {
			report.Status = "backing_off"
			report.Error = b.lastError
			report.RetryAt = ptr(b.retryAt)
			snapshot.Sources = append(snapshot.Sources, report)
			continue
		}
		if ctx.Err() != nil {
			report.Status = "failed"
			report.Error = "budget exceeded"
			if next == "" {
				next = k
			}
			snapshot.Sources = append(snapshot.Sources, report)
			continue
		}
		if isBMCSource(k) && bmcGateFailed {
			// The attempt gate could not be persisted earlier this cycle. Never
			// run a BMC tool without a recorded gate, so every remaining BMC
			// source is skipped outright (no report entry) rather than retried.
			continue
		}
		if isBMCSource(k) && !bmcStarted {
			// Persist the daily attempt before the first BMC tool invocation,
			// under the same lock and through the same sequence-reserving
			// helper the end-of-Run persistence uses, so a crash between this
			// write and the final one still leaves the gate recorded (an
			// attempt, successful or not, consumes the day) and never
			// fabricates a completed observation on restart.
			c.mu.Lock()
			pending := c.state
			pending.BMCLastRun = now
			persistErr := reserveSequence(c.dir, &pending)
			if persistErr == nil {
				c.state = pending
			}
			c.mu.Unlock()
			if persistErr != nil {
				// c.state is left unchanged: reserveSequence failed before
				// writing, so this is not treated as a consumed daily attempt
				// and will be retried on the next cycle. The BMC tool for `k`
				// never runs; the non-BMC components already collected above
				// (and any collected below) still make it into the snapshot.
				slog.Warn("hardware BMC attempt gate not persisted; skipping BMC collection this cycle", "error", persistErr)
				report.Status = "failed"
				report.Error = persistErr.Error()
				snapshot.Sources = append(snapshot.Sources, report)
				bmcGateFailed = true
				continue
			}
			bmcStarted = true
		}
		start := time.Now()
		r, e := collectors.Guard("hwhealth."+string(k), func() (Result, error) { return s.Collect(ctx, a) })
		report.DurationMs = time.Since(start).Milliseconds()
		report.Warnings = r.Warnings
		if r.ToolVersion != "" {
			report.ToolVersion = r.ToolVersion
		}
		if isBMCSource(k) && errors.Is(e, errNoBMC) {
			report.Status = "unavailable"
		} else if e != nil && len(r.Components) == 0 {
			report.Status = "failed"
			report.Error = e.Error()
			b.finish(now, e)
		} else {
			report.Status = "ok"
			report.Complete = ptr(r.Complete && e == nil)
			if e != nil {
				report.Warnings = append(report.Warnings, e.Error())
			}
			snapshot.Components = append(snapshot.Components, r.Components...)
			b.finish(now, nil)
			if isBMCSource(k) && len(r.Components) > 0 {
				bmcAnswered = true
			}
		}
		snapshot.Sources = append(snapshot.Sources, report)
	}
	if cfg.Enabled && !noTools {
		for _, t := range []Tier{TierRAID, TierDisk} {
			if ranTiers[t] {
				snapshot.TiersRun = append(snapshot.TiersRun, string(t))
			}
		}
		if len(snapshot.TiersRun) == 0 {
			return nil, nil
		}
	}
	topology, topologyLimited := boundedVendorTopology(c.state.VendorTopology, snapshot.Components, snapshot.Sources, now, cfg.PollInterval)
	if topologyLimited {
		for i := range snapshot.Sources {
			report := &snapshot.Sources[i]
			if vendorSource(report.Source) && report.Status == "ok" {
				report.Complete = ptr(false)
				report.Warnings = append(report.Warnings, "vendor topology limited; Windows suppression disabled")
			}
		}
	}
	snapshot.Components = merge(snapshot.Components, c.cache, now, cfg.DiskHealthInterval, topology)
	limitSnapshot(snapshot)
	// Cache contains unique serial entries only. Bound retention on many changing devices.
	if len(c.cache) > 64 {
		keys := []string{}
		for k := range c.cache {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return c.cache[keys[i]].ObservedAt.After(c.cache[keys[j]].ObservedAt) })
		for _, k := range keys[64:] {
			delete(c.cache, k)
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if revision != c.revision {
		return nil, nil
	}
	if parent.Err() != nil {
		return nil, parent.Err()
	}
	pending := c.state
	pending.VendorTopology = topology
	pending.Next = next
	if noTools {
		pending.LastNone = now
	}
	if e := writeJSON(filepath.Join(c.dir, "hwhealth_smart_cache.json"), c.cache); e != nil {
		return nil, fmt.Errorf("persist hardware SMART cache: %w", e)
	}
	// Unconditional, exactly as before the BMC gate-persist handling above: if
	// the earlier BMC gate write failed here transiently, this second write to
	// the same state file gets a fresh chance to succeed and the snapshot
	// ships with an advanced sequence; if the state file is persistently
	// unwritable, Run fails here as it always has.
	if e := reserveSequence(c.dir, &pending); e != nil {
		return nil, e
	}
	c.state = pending
	snapshot.Sequence = c.state.Sequence
	if !cfg.Enabled {
		c.disabledReported = true
	}
	return snapshot, nil
}

// Zod string .max() uses JavaScript length: UTF-16 code units, not rune count.
func wireStringLen(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

func cut(s string, n int) string {
	units := 0
	for i, r := range s {
		units += utf16.RuneLen(r)
		if units > n {
			return s[:i]
		}
	}
	return s
}

// Runtime version is injected by heartbeat after limitSnapshot; bound it at serialization.
func (s Snapshot) MarshalJSON() ([]byte, error) {
	type wire Snapshot
	out := wire(s)
	out.AgentVersion = cut(out.AgentVersion, 50)
	return json.Marshal(out)
}

func limitSnapshot(s *Snapshot) {
	incomplete := func(k Kind) {
		for i := range s.Sources {
			if s.Sources[i].Source == k && s.Sources[i].Status == "ok" {
				s.Sources[i].Complete = ptr(false)
				s.Sources[i].Warnings = append(s.Sources[i].Warnings, "component output limited")
			}
		}
	}
	kept := []Component{}
	seen := map[string]bool{}
	for _, c := range s.Components {
		if wireStringLen(c.ComponentKey) > 200 || c.ComponentKey == "" || wireStringLen(c.State) > 40 || c.State == "" || seen[c.ComponentKey] || len(kept) >= 2000 {
			incomplete(c.Source)
			continue
		}
		seen[c.ComponentKey] = true
		c.Name = cut(c.Name, 200)
		if c.Name == "" {
			c.Name = c.ComponentKey
		}
		for _, p := range []*string{c.Model, c.Serial, c.StateDetail} {
			if p != nil {
				*p = cut(*p, 200)
			}
		}
		if c.Firmware != nil {
			*c.Firmware = cut(*c.Firmware, 100)
		}
		if c.ParentKey != nil && wireStringLen(*c.ParentKey) > 200 {
			c.ParentKey = nil
			incomplete(c.Source)
		}
		if c.TemperatureC != nil && (*c.TemperatureC < -50 || *c.TemperatureC > 200) {
			c.TemperatureC = nil
		}
		if c.ProgressPercent != nil && (*c.ProgressPercent < 0 || *c.ProgressPercent > 100) {
			c.ProgressPercent = nil
		}
		if c.Attributes == nil {
			c.Attributes = map[string]any{}
		}
		b, e := json.Marshal(c.Attributes)
		if e != nil || len(b) > 8192 {
			c.Attributes = map[string]any{}
			incomplete(c.Source)
		}
		kept = append(kept, c)
	}
	s.Components = kept
	for i := range s.Sources {
		r := &s.Sources[i]
		r.Path = cut(r.Path, 500)
		r.ToolVersion = cut(r.ToolVersion, 100)
		r.Error = cut(r.Error, 500)
		if len(r.Warnings) > 50 {
			r.Warnings = r.Warnings[:50]
		}
		for j := range r.Warnings {
			r.Warnings[j] = cut(r.Warnings[j], 500)
		}
	}
	for len(s.Components) > 0 {
		b, e := json.Marshal(s)
		if e == nil && len(b) < 2*1024*1024-1024 {
			break
		}
		last := s.Components[len(s.Components)-1]
		incomplete(last.Source)
		s.Components = s.Components[:len(s.Components)-1]
	}
	for i := range s.Sources {
		if len(s.Sources[i].Warnings) > 50 {
			s.Sources[i].Warnings = s.Sources[i].Warnings[:50]
		}
	}
}
