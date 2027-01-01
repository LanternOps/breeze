package backup

import "time"

// Keep the file pass and seed counters intact while a storage wait
// temporarily replaces the visible phase. The keepalive shares this lock.
type runPhases struct {
	jobID              string
	reconcile          bool
	inventoryAfterWait bool
	report             ProgressFn
	reporting          *seedReporting
	latest             RunProgress
	phaseFiles         int
	current, visible   string
	started            time.Time
	until              time.Time
	tick               func()
}

// onTick calls fn with every progress report, so at least every
// progressKeepaliveInterval for as long as the run lasts. fn must not block.
func (r *runPhases) onTick(fn func()) {
	r.reporting.mu.Lock()
	defer r.reporting.mu.Unlock()
	r.tick = fn
}

func (r *runPhases) progress(p RunProgress) {
	r.reporting.mu.Lock()
	defer r.reporting.mu.Unlock()
	r.reporting.fill(&p)
	r.latest = p
	r.send()
	if r.tick != nil {
		r.tick()
	}
}

func (r *runPhases) start(phase string) {
	if r == nil {
		return
	}
	r.reporting.mu.Lock()
	defer r.reporting.mu.Unlock()
	if phase != r.current {
		r.phaseFiles = 0
		r.current = phase
		r.send()
	}
}

func (r *runPhases) afterCheck(journal *snapshotJournal) {
	if journal != nil && journal.resumed {
		r.start("recovering")
	} else {
		r.start("uploading")
	}
}

// Replay the latest counters on a wait transition. Ticks update those
// counters but must not replace the wait until the provider clears it.
func (r *runPhases) wait(until time.Time) {
	r.reporting.mu.Lock()
	defer r.reporting.mu.Unlock()
	r.until = until
	// The initial writer fence comes after the checkpoint download.
	if until.IsZero() && (r.current == "" || r.current == "preparing") {
		r.current = "scanning"
		if r.inventoryAfterWait {
			r.current = "inventorying"
		}
	}
	r.send()
}

func (r *runPhases) send() {
	p := r.latest
	p.Phase = r.current
	// Keep this display count out of the file pass and its final totals.
	if r.current == "scanning" || r.current == "checking" {
		p.PhaseFiles = r.phaseFiles
	}
	if !r.until.IsZero() {
		p.Phase = "waiting_for_previous_writer"
		p.SeedPhase = p.Phase
		p.WriterWaitUntil = r.until.UTC().Format(time.RFC3339Nano)
	} else if r.visible == "waiting_for_previous_writer" && p.SeedPhase == "" {
		// Older servers use this marker to clear the wait.
		p.SeedPhase = "scanning"
	}
	if p.Phase == "uploading" && p.SeedPhase == "inventorying" {
		// Older helpers sent uploading throughout inventory. Keep the new
		// transition distinct while the first upload frame is being built.
		p.SeedPhase = "seeding"
		if r.reconcile {
			p.SeedPhase = "reconciling"
		}
	}
	if p.Phase != r.visible {
		r.finish()
		r.visible, r.started = p.Phase, time.Now()
		log.Info("Backup phase started", "jobId", r.jobID, "phase", p.Phase)
	}
	if r.report != nil {
		r.report(p)
	}
}

func (r *runPhases) finish() string {
	if r.visible != "" {
		log.Info("Backup phase ended", "jobId", r.jobID, "phase", r.visible, "duration", time.Since(r.started).String())
	}
	return r.visible
}

// Each pass has one producer. Only throttled updates take the reporting
// lock. Keepalives and writer waits replay the same count until transition.
func (r *runPhases) countFiles(phase string) func() {
	if r == nil || r.report == nil {
		return nil
	}
	var last time.Time
	n := 0
	return func() {
		n++
		if time.Since(last) < progressThrottle {
			return
		}
		last = time.Now()
		r.reporting.mu.Lock()
		defer r.reporting.mu.Unlock()
		if r.current == phase {
			r.phaseFiles = n
			r.send()
		}
	}
}
