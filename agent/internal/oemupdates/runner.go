package oemupdates

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/procident"
)

// maxRunDuration bounds a run without a firmware install. It sits under the
// API's 2 h stale-command reaper, so the agent reports before the row is reaped.
const maxRunDuration = 110 * time.Minute

// runDeadline is maxRunDuration, a variable so tests can shorten it.
var runDeadline = maxRunDuration

// flashSectionKind names this feature's flash-guard sections.
const flashSectionKind = "oem_update"

const workDir = "work"

// Run executes one oem_update_run. The order is fixed: seams, elevation,
// request, notAfter, lock, marker, preflight, tool (gate, fresh verification,
// install), category split, re-check, flash guard, Apply, mapped result, marker
// end. It never returns a result the contract would refuse: anything else
// becomes "failed" with errorCode result_invalid.
func Run(ctx context.Context, req RunRequest, lane Lane, deps Deps) RunResult {
	return finalize(req, lane, runChecked(ctx, req, lane, deps))
}

func runChecked(ctx context.Context, req RunRequest, lane Lane, deps Deps) RunResult {
	if deps.Store == nil || deps.Exec == nil || deps.Verifier == nil {
		return refuse(req.Lane, OutcomeFailed, "deps_missing", errors.New("run needs a store, an exec and a verifier"))
	}
	elevated := deps.Elevated
	if elevated == nil {
		elevated = isElevated
	}
	if !elevated() {
		return refuse(req.Lane, OutcomeFailed, "not_elevated", errNotElevated)
	}
	if err := req.validate(true); err != nil {
		return refuse(req.Lane, OutcomeFailed, "invalid_request", err)
	}
	if lane == nil || lane.ID() != req.Lane {
		return refuse(req.Lane, OutcomeFailed, "invalid_request", errors.New("lane does not match the request"))
	}
	start := deps.now()
	// Review Focus 4: a device clock running fast refuses here, the safe
	// direction; a slow one is stopped server-side by deliver_by.
	if !start.Before(req.NotAfter) {
		return refuse(req.Lane, OutcomeRetryLater, "not_after_passed",
			fmt.Errorf("now %s is not before notAfter %s", start.Format(time.RFC3339), req.NotAfter.Format(time.RFC3339)))
	}
	release, err := AcquireRunLock(deps.Store)
	if err != nil {
		return refuse(req.Lane, OutcomeRetryLater, "run_in_flight", err)
	}
	defer release()
	// A vendor tool an earlier agent process started may still be installing
	// (#14541): Dell's tool outlives the agent. Nothing starts beside it, and
	// its marker, which the next report is read from, is not overwritten.
	if prev, err := ReadMarker(deps.Store); err == nil && prev.EndedAt == nil && prev.ToolProcess != nil {
		switch {
		case deps.toolStillRunning(prev):
			return refuse(req.Lane, OutcomeRetryLater, "vendor_tool_still_running",
				fmt.Errorf("the vendor tool of command %s is still running", prev.CommandID))
		case isThisProcess(prev.Agent):
			// This process ran it and failed to close its marker; its result
			// already left. Close it here rather than refuse every run.
			if err := recoverLocked(deps, prev); err != nil {
				log.Warn("could not close this process's earlier run marker", "commandId", prev.CommandID, "error", err.Error())
			}
		default:
			// A previous process's run whose tool has exited: the agent's
			// watch is about to report it from this marker.
			return refuse(req.Lane, OutcomeRetryLater, "previous_run_unreported",
				fmt.Errorf("the run of command %s has not been reported yet", prev.CommandID))
		}
	}

	r := &run{req: req, lane: lane, deps: deps, start: start}
	r.marker = Marker{CommandID: req.CommandID, Lane: req.Lane, Trigger: req.Trigger, StartedAt: start, Stage: StageStarting}
	if self, err := selfRef(); err == nil {
		r.marker.Agent = &self
	}
	if err := WriteMarker(deps.Store, r.marker); err != nil {
		// No durable record means a restart could not tell this run happened,
		// and a firmware install could not be verified: refuse.
		return refuse(req.Lane, OutcomeFailed, "marker_unwritable", err)
	}
	result := r.execute(ctx)
	deps.progress(StageReporting)
	r.end(result)
	return result
}

// finalize is the last contract check on every result Run returns. The
// fallback carries only fields it sets itself.
func finalize(req RunRequest, lane Lane, res RunResult) RunResult {
	if res.Takeover == "" {
		res.Takeover = TakeoverNotAttempted
	}
	err := res.Validate()
	if err == nil {
		return res
	}
	id := req.Lane
	if !IsLane(id) && lane != nil {
		id = lane.ID()
	}
	if !IsLane(id) {
		id = LaneDell // unreachable through the handler, which parses the lane first
	}
	log.Warn("vendor update result failed the contract; reporting failed", "lane", id, "error", err.Error())
	return RunResult{Lane: id, Outcome: OutcomeFailed, ErrorCode: strPtr("result_invalid"), Takeover: TakeoverNotAttempted}
}

type run struct {
	req     RunRequest
	lane    Lane
	deps    Deps
	start   time.Time
	marker  Marker
	pending PendingVerification
	// mayHaveInstalled is set once a process that is not read-only is started.
	mayHaveInstalled bool
	// gateNote names a firmware gate whose reading failed, so an all-skipped
	// outcome says the reading failed rather than only "no key" or "battery".
	gateNote map[string]string
}

func (r *run) setStage(stage string) {
	r.marker.Stage = stage
	if err := WriteMarker(r.deps.Store, r.marker); err != nil {
		log.Warn("could not update the vendor update run marker", "stage", stage, "error", err.Error())
	}
}

func (r *run) execute(ctx context.Context) RunResult {
	deps := r.deps
	if deps.Preflight != nil {
		if err := deps.Preflight(); err != nil {
			return r.finish(refuse(r.req.Lane, OutcomeRetryLater, "preflight_failed", err), ToolState{}, nil)
		}
	}

	deadline := r.start.Add(runDeadline)
	runCtx, cancelRun := context.WithDeadline(ctx, deadline)
	defer cancelRun()

	deps.progress(StageVerifying)
	r.setStage(StageVerifying)
	tool, outcome, err := EnsureTool(runCtx, r.lane, r.req.Tool, deps)
	if outcome != "" {
		return r.finish(refuse(r.req.Lane, outcome, codeOr(err, "tool_unavailable"), err), ToolState{}, nil)
	}
	r.marker.ToolVersion = tool.Version

	// A scheduled run never writes the vendor tool's own schedule or settings,
	// and never starts the tool to read them (#12267). It runs as Run Now does,
	// and every result reports takeover not_attempted. A lane may still read
	// its tool's configuration from the registry (ToolConfigCheckedLane).

	plan, skips, err := r.splitCategories()
	if err != nil {
		return r.finish(refuse(r.req.Lane, OutcomeFailed, codeOr(err, "invalid_filter"), err), tool, skips)
	}
	if len(plan.Categories) == 0 {
		return r.finish(r.allSkipped(skips), tool, skips)
	}
	dir, err := deps.Store.Dir(workDir)
	if err != nil {
		return r.finish(refuse(r.req.Lane, OutcomeFailed, "store_unavailable", err), tool, skips)
	}
	plan.WorkDir = dir

	// The tool step can take a while (a download, an install). Re-check
	// everything that gates starting before anything irreversible begins.
	if refusal, stop := r.recheck(ctx, deadline); stop {
		return r.finish(refusal, tool, skips)
	}
	// Read again before the flash guard and Apply: the tool step may have
	// installed or replaced it, and an install can leave its default
	// configuration (Dell: automatic updates, #12267).
	if outcome, err := checkToolConfig(r.lane); outcome != "" {
		return r.finish(refuse(r.req.Lane, outcome, codeOr(err, "tool_config_unchecked"), err), tool, skips)
	}
	// A section left by a previous process may belong to a flash that is
	// still running; no vendor tool starts beside it.
	if deps.Guard != nil {
		if s, active := deps.Guard.Active(); active {
			if s.AwaitingRestart {
				// Staged firmware waits for its restart (#14541): the restart is
				// owed, exactly as a vendor tool's own "reboot first" reads.
				res := refuse(r.req.Lane, OutcomeBlockedRebootPending, "firmware_awaiting_restart",
					fmt.Errorf("firmware staged by command %s waits for a restart", s.CommandID))
				res.RebootRequired = true
				return r.finish(res, tool, skips)
			}
			return r.finish(refuse(r.req.Lane, OutcomeRetryLater, "flash_in_progress",
				fmt.Errorf("flash section open for command %s", s.CommandID)), tool, skips)
		}
	}

	// flash: the plan writes BIOS or firmware, so every firmware gate applied
	// and a post-reboot verification is owed. mayFlash adds runs whose tool can
	// write firmware the filter cannot exclude: they hold the guard and are
	// never killed too, but owe no BitLocker verification.
	flash := plan.HasFlash()
	mayFlash := flash || r.lane.FlashesOutsideFilter()
	releaseGuard := func() {}
	if mayFlash {
		release, refusal, err := r.enterFlash(flash)
		if err != nil {
			return r.finish(refusal, tool, skips)
		}
		var once sync.Once
		releaseGuard = func() {
			once.Do(func() {
				if err := release(); err != nil {
					log.Error("could not release the flash guard section; power actions stay held until it expires",
						"commandId", r.req.CommandID, "error", err.Error())
				}
			})
		}
		// Released even if Apply panics: a held section blocks every reboot.
		defer releaseGuard()
	} else {
		deps.progress(StageInstalling)
		r.setStage(StageInstalling)
	}

	applyCtx := runCtx
	if mayFlash {
		// Never killed while the guard is held: not at the deadline and not
		// when the agent stops. The ceiling is the section's own TTL, past
		// which the guard no longer holds power actions back either.
		var cancelFlash context.CancelFunc
		applyCtx, cancelFlash = context.WithTimeout(context.WithoutCancel(ctx), flashguard.MaxTTL)
		defer cancelFlash()
	}
	res, applyErr := r.lane.Apply(applyCtx, tool, plan, trackedExec{r: r, inner: deps.Exec, section: mayFlash})
	if flash && res.RebootRequired && flashMayHaveRun(res.Outcome) {
		// The install staged firmware that applies at the restart (#14541):
		// the section holds until then. Failing that, it is released as before.
		if err := deps.Guard.HoldForRestart(r.req.CommandID); err != nil {
			log.Warn("could not hold the flash guard for the restart; released at the end of the install", "error", err.Error())
			releaseGuard()
		}
	} else {
		releaseGuard()
	}

	switch {
	case mayFlash && !deps.now().Before(deadline):
		// The install overran while it could not be stopped. What the tool
		// reported stands, so a reboot it needs is still scheduled; the overrun
		// is named. With nothing reported, the run is interrupted.
		if res.Outcome == "" {
			res.Outcome = OutcomeInterrupted
		}
		if res.ErrorCode == nil {
			res.ErrorCode = strPtr("flash_overran_deadline")
		}
	case applyErr != nil && !mayFlash && errors.Is(applyCtx.Err(), context.DeadlineExceeded):
		res.Outcome, res.ErrorCode = OutcomeFailed, strPtr("deadline_exceeded")
	case applyErr != nil && !mayFlash && ctx.Err() != nil:
		res.Outcome, res.ErrorCode = OutcomeInterrupted, strPtr("agent_stopping")
	case applyErr != nil && res.Outcome == "":
		res.Outcome = OutcomeFailed
		if res.ErrorCode == nil {
			res.ErrorCode = strPtr(codeOr(applyErr, "apply_failed"))
		}
	}
	if applyErr != nil {
		if res.ErrorCode == nil {
			if code := errorCodeOf(applyErr); code != "" {
				res.ErrorCode = &code
			}
		}
		log.Warn("vendor update tool run failed", "lane", r.req.Lane, "outcome", string(res.Outcome), "error", applyErr.Error())
	}
	return r.finish(res, tool, skips)
}

// trackedExec records each process a run starts: in the marker, so the next
// agent start can find a tool that outlived this process, and, inside a flash
// guard section, as one of the section's owners. A process the section cannot
// record is not started, because it could outlive a record that does not name
// it (#14541).
type trackedExec struct {
	r       *run
	inner   Exec
	section bool
}

func (e trackedExec) Run(ctx context.Context, spec ExecSpec) (ExecResult, error) {
	r := e.r
	cmd := r.req.CommandID
	// The marker must never name an earlier process of this run once a new one
	// may exist: a restart would read that one's finished output as this
	// run's. Cleared first; a marker that cannot be written starts nothing.
	r.marker.ToolProcess, r.marker.ToolOutput = nil, ""
	// The same write settles, before the process exists, whether the run may
	// have installed something from here on.
	r.mayHaveInstalled = r.mayHaveInstalled || !spec.ReadOnly
	r.marker.ScanOnly = !r.mayHaveInstalled
	if err := WriteMarker(r.deps.Store, r.marker); err != nil {
		return ExecResult{}, runErr("marker_unwritable", fmt.Errorf("clear the run marker before a vendor process start: %w", err))
	}
	if e.section {
		if err := r.deps.Guard.BeginSpawn(cmd); err != nil {
			return ExecResult{}, runErr("flash_guard_unavailable", fmt.Errorf("record a vendor process start: %w", err))
		}
	}
	started := false
	outer := spec.OnStart
	spec.OnStart = func(ref procident.Ref) {
		started = true
		r.marker.ToolProcess, r.marker.ToolOutput = &ref, spec.StdoutFile
		if err := WriteMarker(r.deps.Store, r.marker); err != nil {
			log.Error("could not record the vendor process in the run marker; a restart cannot find it", "pid", ref.PID, "error", err.Error())
		}
		if e.section {
			if err := r.deps.Guard.AddOwner(cmd, ref); err != nil {
				log.Error("could not record the vendor process in the flash guard section; it holds until its TTL",
					"pid", ref.PID, "error", err.Error())
			}
		}
		if outer != nil {
			outer(ref)
		}
	}
	res, err := e.inner.Run(ctx, spec)
	if e.section && !started {
		if eerr := r.deps.Guard.EndSpawn(cmd); eerr != nil {
			log.Warn("could not end a vendor process start in the flash guard section; it holds until its TTL", "error", eerr.Error())
		}
	}
	return res, err
}

// recheck refuses a run that should no longer start: the agent is stopping,
// notAfter has passed, or the run deadline has.
func (r *run) recheck(ctx context.Context, deadline time.Time) (RunResult, bool) {
	now := r.deps.now()
	switch {
	case ctx.Err() != nil:
		return refuse(r.req.Lane, OutcomeInterrupted, "agent_stopping", ctx.Err()), true
	case !now.Before(r.req.NotAfter):
		return refuse(r.req.Lane, OutcomeRetryLater, "not_after_passed", errors.New("notAfter passed before the install")), true
	case !now.Before(deadline):
		return refuse(r.req.Lane, OutcomeFailed, "deadline_exceeded", errors.New("run deadline passed before the install")), true
	}
	return RunResult{}, false
}

// enterFlash opens the flash-guard section and makes the run durable before a
// run that may write firmware starts. With verify (the plan has BIOS or
// firmware) the marker says a flash began and a pending verification exists
// in case the machine never comes back to this process. The writes are
// mandatory; failing any releases the section and refuses.
func (r *run) enterFlash(verify bool) (release func() error, refusal RunResult, err error) {
	deps := r.deps
	if deps.Guard == nil {
		err = errors.New("no flash guard")
		return nil, refuse(r.req.Lane, OutcomeFailed, "flash_guard_unavailable", err), err
	}
	release, err = deps.Guard.Enter(flashSectionKind, r.req.CommandID, flashguard.MaxTTL)
	if err != nil {
		if errors.Is(err, flashguard.ErrPowerActionPending) || errors.Is(err, flashguard.ErrSectionActive) {
			return nil, refuse(r.req.Lane, OutcomeBlockedRebootPending, "flash_guard_busy", err), err
		}
		return nil, refuse(r.req.Lane, OutcomeFailed, "flash_guard_unavailable", err), err
	}
	if d, ok := r.lane.(detachedInstaller); ok && d.installsOutsideTool() {
		// Unmarked, the section could end while the vendor's service still
		// writes. Refuse rather than run so.
		if err = deps.Guard.SetDetached(r.req.CommandID); err != nil {
			if rerr := release(); rerr != nil {
				log.Error("could not release the flash guard section; power actions stay held until it expires", "error", rerr.Error())
			}
			return nil, refuse(r.req.Lane, OutcomeFailed, "flash_guard_unavailable", err), err
		}
	}
	r.marker.Stage = StageInstalling
	if verify {
		r.pending = PendingVerification{CommandID: r.req.CommandID, VerifyAfter: deps.now(), CreatedAt: deps.now()}
		if deps.System != nil {
			if bios, berr := deps.System.BiosVersion(); berr == nil {
				r.pending.BiosVersionBefore = sanitizeToolText(bios, maxVersionLen)
			} else {
				log.Debug("BIOS version unreadable before a firmware install; no before/after comparison", "error", berr.Error())
			}
		}
		r.marker.FlashStarted = true
	}
	if err = WriteMarker(deps.Store, r.marker); err == nil && verify {
		err = addPendingVerification(deps.Store, r.pending)
	}
	if err != nil {
		r.marker.FlashStarted = false
		if rerr := release(); rerr != nil {
			log.Error("could not release the flash guard section; power actions stay held until it expires", "error", rerr.Error())
		}
		if verify {
			if rerr := removePendingVerification(deps.Store, r.req.CommandID); rerr != nil {
				log.Warn("could not clear the pending verification of a refused flash; a spurious report may follow", "error", rerr.Error())
			}
		}
		return nil, refuse(r.req.Lane, OutcomeFailed, "marker_unwritable", err), err
	}
	deps.progress(StageInstalling)
	return release, RunResult{}, nil
}

// splitCategories asks the lane what it will run, then removes the firmware
// categories that fail their gates, in order: a reboot Breeze controls, power,
// a current recovery key. The checks run here, immediately before the install.
func (r *run) splitCategories() (FilterPlan, []SkippedCategory, error) {
	plan, err := r.lane.Filter(r.req.Categories, r.req.BlockedUpdateIDs)
	if err != nil {
		return FilterPlan{}, nil, err
	}
	if err := checkNarrowed(plan, r.req.Categories, r.req.BlockedUpdateIDs); err != nil {
		return FilterPlan{}, nil, err
	}
	var skips []SkippedCategory
	needReboot := map[string]bool{}
	for _, c := range r.lane.SkippedForNoReboot() {
		needReboot[c] = true
	}
	keep := plan.Categories[:0:0]
	for _, c := range plan.Categories {
		if needReboot[c] && !r.req.RebootControlled {
			skips = append(skips, SkippedCategory{Category: c, Reason: SkipNoRebootControl})
			continue
		}
		keep = append(keep, c)
	}

	skipFlash := func(reason, why string) {
		next := keep[:0:0]
		for _, c := range keep {
			if IsFlashCategory(c) {
				skips = append(skips, SkippedCategory{Category: c, Reason: reason})
				continue
			}
			next = append(next, c)
		}
		if len(next) != len(keep) {
			log.Info("firmware categories skipped", "lane", r.req.Lane, "reason", reason, "detail", why)
		}
		keep = next
	}
	hasFlash := func() bool {
		for _, c := range keep {
			if IsFlashCategory(c) {
				return true
			}
		}
		return false
	}
	unreadable := func(reason, code string) {
		if r.gateNote == nil {
			r.gateNote = map[string]string{}
		}
		r.gateNote[reason] = code
	}
	if hasFlash() {
		if r.deps.Power == nil {
			unreadable(SkipPower, "power_unreadable")
			skipFlash(SkipPower, "no power reading")
		} else if status, err := r.deps.Power.Status(); err != nil {
			unreadable(SkipPower, "power_unreadable")
			skipFlash(SkipPower, err.Error())
		} else if ok, why := CheckFlashPower(status); !ok {
			skipFlash(SkipPower, why)
		}
	}
	if hasFlash() {
		if r.deps.Protectors == nil {
			unreadable(SkipNoRecoveryKey, "bitlocker_unreadable")
			skipFlash(SkipNoRecoveryKey, "no protector reading")
		} else if live, err := r.deps.Protectors.Live(); err != nil {
			unreadable(SkipNoRecoveryKey, "bitlocker_unreadable")
			skipFlash(SkipNoRecoveryKey, err.Error())
		} else if !CheckRecoveryKey(live.RecoveryPasswordIDs, r.req.EscrowedProtectorIDs, live.BitLockerOn) {
			skipFlash(SkipNoRecoveryKey, "no live recovery-password protector is escrowed")
		}
	}
	if len(keep) == len(plan.Categories) {
		return plan, skips, nil
	}
	if len(keep) == 0 {
		return FilterPlan{}, skips, nil
	}
	plan, err = r.lane.Filter(keep, r.req.BlockedUpdateIDs)
	if err == nil {
		err = checkNarrowed(plan, keep, r.req.BlockedUpdateIDs)
	}
	return plan, skips, err
}

// checkNarrowed refuses a lane plan wider than what was asked: a category not
// requested (or repeated, or unknown), or a requested blocked id dropped.
func checkNarrowed(plan FilterPlan, cats, blocked []string) error {
	seen := map[string]bool{}
	for _, c := range plan.Categories {
		if !IsCategory(c) || !contains(cats, c) || seen[c] {
			return runErr("lane_filter_widened", fmt.Errorf("lane plan category %q was not requested", c))
		}
		seen[c] = true
	}
	for _, id := range blocked {
		if !contains(plan.BlockedIDs, id) {
			return runErr("lane_filter_widened", fmt.Errorf("lane plan dropped blocked id %q", id))
		}
	}
	return nil
}

// allSkipped names the outcome when every category was skipped: a missing key
// first, then power, since those are what a tech can act on. When the gate's
// reading failed, errorCode says so, so the tech chases the right cause.
func (r *run) allSkipped(skips []SkippedCategory) RunResult {
	lane := r.req.Lane
	has := func(reason string) bool {
		for _, s := range skips {
			if s.Reason == reason {
				return true
			}
		}
		return false
	}
	switch {
	case has(SkipNoRecoveryKey):
		return refuse(lane, OutcomeBlockedNoRecoveryKey, r.gateNote[SkipNoRecoveryKey], nil)
	case has(SkipPower):
		return refuse(lane, OutcomeBlockedOnBattery, r.gateNote[SkipPower], nil)
	}
	return refuse(lane, OutcomeFailed, "all_categories_skipped", errors.New("every requested category was skipped"))
}

// finish normalizes a result against the contract.
func (r *run) finish(res RunResult, tool ToolState, skips []SkippedCategory) RunResult {
	res.Lane = r.req.Lane
	// No lane takes a vendor schedule over (#12267), so no result may claim one.
	if res.Takeover != "" && res.Takeover != TakeoverNotAttempted {
		log.Warn("lane result claimed a vendor schedule takeover; reporting not_attempted", "lane", r.req.Lane, "takeover", res.Takeover)
	}
	res.Takeover = TakeoverNotAttempted
	if tool.Version != "" {
		v := sanitizeToolText(tool.Version, maxVersionLen)
		res.ToolVersion = &v
	}
	res.SkippedCategories = mergeSkips(res.SkippedCategories, skips)
	res.Items = sanitizeItems(res.Items)
	if err := res.Validate(); err != nil {
		log.Warn("vendor update result failed the contract; reporting failed", "lane", r.req.Lane, "error", err.Error())
		// Only fields set here, plus the reboot flags: a bool cannot break the
		// contract, and a reboot the tool needs must still be scheduled.
		return RunResult{
			Lane: r.req.Lane, Outcome: OutcomeFailed, ErrorCode: strPtr("result_invalid"),
			RebootRequired: res.RebootRequired, ShutdownRequired: res.ShutdownRequired, Takeover: TakeoverNotAttempted,
		}
	}
	return res
}

func mergeSkips(a, b []SkippedCategory) []SkippedCategory {
	seen := map[string]bool{}
	var out []SkippedCategory
	for _, s := range append(append([]SkippedCategory(nil), b...), a...) {
		if seen[s.Category] || !IsCategory(s.Category) {
			continue
		}
		seen[s.Category] = true
		out = append(out, s)
	}
	return out
}

func sanitizeItems(items []Item) []Item {
	if len(items) > maxItems {
		items = items[:maxItems]
	}
	out := make([]Item, 0, len(items))
	for _, it := range items {
		out = append(out, Item{
			Title:    sanitizeToolText(it.Title, maxItemTitle),
			Category: it.Category,
			Version:  sanitizeToolText(it.Version, maxVersionLen),
			Result:   it.Result,
		})
	}
	return out
}

// end records the outcome in the marker, and whether the next start after a
// reboot must verify a firmware install.
func (r *run) end(res RunResult) {
	now := r.deps.now()
	r.marker.EndedAt = &now
	r.marker.Outcome = res.Outcome
	r.marker.RebootRequired, r.marker.ShutdownRequired = res.RebootRequired, res.ShutdownRequired
	if err := WriteMarker(r.deps.Store, r.marker); err != nil {
		log.Warn("could not end the vendor update run marker", "error", err.Error())
	}
	if !r.marker.FlashStarted {
		return
	}
	if !flashMayHaveRun(res.Outcome) {
		if err := removePendingVerification(r.deps.Store, r.req.CommandID); err != nil {
			log.Warn("could not clear a pending vendor update verification", "error", err.Error())
		}
		return
	}
	// The reboot the install needs comes after it ends.
	r.pending.VerifyAfter = now
	if err := addPendingVerification(r.deps.Store, r.pending); err != nil {
		log.Warn("could not update a pending vendor update verification; the one from the flash start stands", "error", err.Error())
	}
}

func flashMayHaveRun(o Outcome) bool {
	switch o {
	case OutcomeNoUpdates, OutcomeNotSupported, OutcomeToolUnavailable, OutcomeBlockedOnBattery,
		OutcomeBlockedRebootPending, OutcomeBlockedNoRecoveryKey, OutcomeRetryLater:
		return false
	}
	return true
}

func refuse(lane string, outcome Outcome, code string, err error) RunResult {
	if err != nil {
		log.Info("vendor update run refused", "lane", lane, "outcome", string(outcome), "errorCode", code, "reason", err.Error())
	}
	r := RunResult{Lane: lane, Outcome: outcome, Takeover: TakeoverNotAttempted}
	if code != "" {
		r.ErrorCode = strPtr(code)
	}
	return r
}

// selfRef is this agent process, read once.
var selfRef = sync.OnceValues(procident.Self)

// isThisProcess reports that ref is this agent process.
func isThisProcess(ref *procident.Ref) bool {
	if ref == nil {
		return false
	}
	self, err := selfRef()
	return err == nil && self == *ref
}

func codeOr(err error, fallback string) string {
	if c := errorCodeOf(err); c != "" {
		return c
	}
	return fallback
}
