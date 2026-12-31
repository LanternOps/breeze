package rebuild

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/layout"
	"github.com/breeze-rmm/agent/internal/backup/winhive"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// runState is the engine's resumable on-disk state: which phases already
// completed destructively (provision, restore) so a re-run after a failure
// does not repeat them.
type runState struct {
	SnapshotID string         `json:"snapshotId"`
	TargetKey  string         `json:"targetKey"`
	Plan       *Plan          `json:"plan"`
	Completed  map[Phase]bool `json:"completed"`
	UpdatedAt  time.Time      `json:"updatedAt"`
	// StateApplied records that a completed restore phase applied the
	// snapshot's system state, so a resumed run (which skips restore) can
	// still satisfy Options.ExpectSystemState in validate (#5412).
	StateApplied bool `json:"stateApplied,omitempty"`
	// Clashed are the entries a completed restore phase left out because
	// another one has their place, for the validate phase of a resumed run.
	Clashed []string `json:"clashed,omitempty"`
	// Platform/HostOS record what wrote this state file (Global Constraint
	// "Platform table, not a second engine" — a resume from a different
	// platform/host is refused, never silently reinterpreted).
	Platform string `json:"platform,omitempty"`
	HostOS   string `json:"hostOs,omitempty"`
	// Volumes is the Windows provision phase's partition number -> volume
	// GUID path map, persisted so a resumed run remounts without
	// re-running WriteGPT/Format (Task 11), and so cleanupLeftovers (below)
	// can tell a crashed vhdx: run apart from one that never reached
	// provision.
	Volumes map[int]string `json:"volumes,omitempty"`
}

// run carries one Run call's working state across its phase functions.
type run struct {
	opts      Options
	sys       System    // Linux seam; nil on a Windows run
	winSys    WinSystem // Windows seam; nil on a Linux run
	result    *Result
	state     *runState
	statePath string
	platform  string // "linux" | "windows", set by resolvePlatform

	disk       string       // Linux: block device under provisioning (/dev/sdb or /dev/loopN)
	diskNumber int          // Windows: the disk number under provisioning (vhdx: from AttachVHDX, disk: parsed from \\.\PhysicalDriveN)
	detach     func() error // image (Linux loop device) and vhdx (Windows AttachVHDX) targets

	winAttached bool           // Windows: r.diskNumber is valid for this process (disk number 0 is a real disk, so the number alone cannot say)
	volumes     map[int]string // partition number -> volume path (WinVolume.GUIDPath), Windows only
	// rootVolume is the root (C:) partition's volume path, r.volumes[root]:
	// the restore target, the disk: work dir's parent and Task 13's
	// validate sampling base (Ruling B1) — securefs opens only a volume
	// root by path and refuses every reparse point below it, and rootDir's
	// folder mount point IS one.
	rootVolume  string
	espVolume   string                    // the ESP's volume path (W06c boot/validate)
	rootDir     string                    // Windows root folder mount (<staging>\root) for external tools (bcdboot); Linux uses rootMount instead
	recoveryDir string                    // Windows Recovery folder mount (<staging>\recovery), "" if the layout has none
	hives       map[string]winhive.Handle // W06c: loaded SYSTEM/SOFTWARE hives, kept open from restore until validate closes them
	controlSets []string                  // W06c: ControlSet00N names identity edits (Select\Default first, then Current)
	// espLetterRelease releases the ESP's temporary drive letter. W06c
	// winBoot assigns it for bcdboot /s and stores the release here without
	// calling it (ruling F9); winTeardown is the releaser on every path.
	espLetterRelease func() error

	staging string
	// Mounts are tracked in two groups so teardown can unmount safely
	// AND deterministically: rootMount (the disk's root partition, mounted
	// at r.staging itself) must always be the very LAST thing unmounted —
	// every other mount point here is nested inside it. treeMounts (the
	// rest of mountTree's real partition mounts — /boot, /boot/efi, ...) is
	// unmounted first, deepest (mount order) last-appended first.
	rootMount    string
	treeMounts   []string
	stateStaging string // downloaded system-state artifacts
	// releaseErr is set when teardown could not unmount the root partition
	// or detach the loop device: the staging image is still live, so
	// convert must not read it.
	releaseErr error
	layout     *layout.Manifest
	manifest   *backup.Snapshot
	warnings   []string
	// failedFiles are source paths the restore phase could not place (only
	// populated under AllowPartialRestore, or when they all clash); validate
	// must not sample them — they were already reported as a warning.
	failedFiles map[string]bool
}

func targetKey(t Target) string {
	h := sha256.Sum256([]byte(string(t.Kind) + ":" + t.Path))
	return hex.EncodeToString(h[:])[:12]
}

// phaseFn pairs one phase with the function that implements it for a given
// platform.
type phaseFn struct {
	phase Phase
	fn    func(context.Context, *run) error
}

// platformPhases is the one phase loop's per-platform table: same eight
// phases, same order, for every platform (Global Constraint "One engine").
var platformPhases = map[string][]phaseFn{
	"linux": {
		{PhasePreflight, preflight}, {PhaseProvision, provision}, {PhaseRestore, restoreTree},
		{PhaseBoot, boot}, {PhaseIdentity, identity}, {PhaseEncryption, encryption}, {PhaseValidate, validate},
		{PhaseConvert, convert},
	},
	"windows": {
		{PhasePreflight, winPreflight}, {PhaseProvision, winProvision}, {PhaseRestore, winRestoreTree},
		{PhaseBoot, winBoot}, {PhaseIdentity, winIdentity}, {PhaseEncryption, winEncryption}, {PhaseValidate, winValidate},
		{PhaseConvert, winConvert},
	},
}

// hostPlatform maps runtime.GOOS onto layout.Platform values; "" = no
// engine for this host. A var so tests can pin it (engine_test.go TestMain).
var hostPlatform = func() string {
	switch runtime.GOOS {
	case "linux", "windows":
		return runtime.GOOS
	}
	return ""
}

// SetHostPlatformForTest pins the platform Run believes it runs on and
// returns the undo. Test-only by convention (like
// backup.SetVolumeNameForTest): other packages' tests (cmd/breeze-backup)
// drive the Linux engine through a fake System on macOS dev hosts.
func SetHostPlatformForTest(p string) (restore func()) {
	prev := hostPlatform
	hostPlatform = func() string { return p }
	return func() { hostPlatform = prev }
}

// prepareRunDirs makes the engine state directory private (created mode 0700
// or tightened to it, owned by this process, reached without an untrusted
// link) and refuses a staging root that other users can write to, or whose
// parent they can: the Linux engine mounts the rebuilt partitions by path
// under the staging root.
func prepareRunDirs(stateDir, stagingRoot string) error {
	if err := securefs.EnsurePrivateDir(stateDir); err != nil {
		return fmt.Errorf("rebuild state directory %s: %w", stateDir, err)
	}
	for _, dir := range []string{filepath.Dir(stagingRoot), stagingRoot} {
		info, err := os.Stat(dir)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return fmt.Errorf("rebuild staging directory %s: %w", dir, err)
		}
		if !info.IsDir() {
			return fmt.Errorf("rebuild staging directory %s is not a directory", dir)
		}
		if writableByOthers(info) {
			return fmt.Errorf("rebuild staging directory %s is writable by other users", dir)
		}
	}
	return nil
}

// writableByOthers reports whether info's permission bits let the group or
// other users write. Windows has no such bits: Go synthesizes them from the
// read-only attribute, so every writable directory reads as 0777 and the bits
// say nothing about who else can write. The Linux engine, the only caller,
// runs on a Windows host only in tests that pin hostPlatform, so there the
// check is skipped; on Linux and macOS it reads the real mode.
func writableByOthers(info fs.FileInfo) bool {
	if runtime.GOOS == "windows" {
		return false
	}
	return info.Mode().Perm()&0o022 != 0
}

// Run executes the eight phases (preflight, provision, restore, boot,
// identity, encryption, validate, convert). It returns (result, nil) on success and
// (result, err) on refusal or failure — result is never nil once options
// validate.
func Run(ctx context.Context, opts Options) (*Result, error) {
	start := time.Now()
	if opts.SnapshotID == "" || opts.Provider == nil {
		return nil, errors.New("rebuild: snapshot id and provider are required")
	}
	if opts.Target.Kind != TargetDisk && opts.Target.Kind != TargetImage && opts.Target.Kind != TargetVHDX {
		return nil, fmt.Errorf("rebuild: unknown target kind %q", opts.Target.Kind)
	}
	if opts.Identity == "" {
		opts.Identity = IdentityOriginal
	}
	// Driver injection is not supported yet. Refuse it here, before
	// leftover cleanup, ForceReprovision's state-file removal, the layout
	// fetch or anything else with a side effect — on every host.
	if len(opts.DriverDirs) > 0 {
		return refusedAtStart(opts, start, &RefusalError{Reason: DriverInjectionUnsupportedReason})
	}
	// The restored system's own boot tools: same point, same guarantee —
	// the opt-in is refused before anything with a side effect, on every
	// host (boot_tools.go).
	if ref := restoredBootToolsRefusal(opts); ref != nil {
		return refusedAtStart(opts, start, ref)
	}
	if opts.StateDir == "" {
		if hostPlatform() == "windows" {
			pd := os.Getenv("ProgramData")
			if pd == "" {
				pd = `C:\ProgramData`
			}
			opts.StateDir = filepath.Join(pd, "Breeze", "rebuild")
		} else {
			opts.StateDir = "/var/lib/breeze/rebuild"
		}
	}
	if opts.StagingRoot == "" {
		opts.StagingRoot = filepath.Join(opts.StateDir, "mnt", opts.SnapshotID)
	}
	if opts.WorkRoot == "" && hostPlatform() == "windows" && opts.Target.Kind == TargetVHDX {
		// disk: (WinPE) targets compute WorkRoot lazily once the staging
		// root is mounted (Global Constraint "Work dir") — winRestoreTree,
		// Task 11.
		opts.WorkRoot = filepath.Join(opts.StateDir, "work", opts.SnapshotID)
	}
	if opts.System == nil {
		opts.System = NewSystem() // nil off Linux
	}
	if opts.WinSystem == nil && hostPlatform() == "windows" {
		opts.WinSystem = NewWinSystem()
	}
	r := &run{opts: opts, sys: opts.System, winSys: opts.WinSystem, staging: opts.StagingRoot,
		result: &Result{SnapshotID: opts.SnapshotID, Target: opts.Target, Identity: opts.Identity, Status: "failed"}}
	// Outside attested mode the result says, once, that nothing was
	// checked against a snapshot attestation (the file restore's own copy
	// of the warning is dropped, see appendRestoreWarnings).
	if w := opts.Integrity.UnattestedWarning(); w != "" {
		r.warnings = append(r.warnings, w)
	}
	r.statePath = filepath.Join(opts.StateDir, fmt.Sprintf("rebuild-%s-%s.json", opts.SnapshotID, targetKey(opts.Target)))
	if hostPlatform() != "windows" {
		if err := prepareRunDirs(opts.StateDir, opts.StagingRoot); err != nil {
			now := time.Now().UTC()
			r.result.PhaseReached = PhasePreflight
			r.result.Phases = append(r.result.Phases, PhaseResult{Phase: PhasePreflight, Status: PhaseFailed, Message: err.Error(), StartedAt: now, CompletedAt: now})
			r.result.Error = err.Error()
			r.result.DurationMs = time.Since(start).Milliseconds()
			return r.result, err
		}
	}
	// cleanupLeftovers reads the state file to find a VHDX a crashed run
	// left attached, so it must run before ForceReprovision discards it.
	cleanupLeftovers(r)
	if opts.ForceReprovision {
		_ = os.Remove(r.statePath)
	}
	r.loadState()
	defer r.teardown()

	if err := resolvePlatform(ctx, r); err != nil {
		if errors.Is(err, ErrUnsupportedHost) {
			return nil, err
		}
		// Layout fetch and platform checks were preflight's first step
		// before this refactor; they still report as the preflight phase.
		r.result.PhaseReached = PhasePreflight
		pr := PhaseResult{Phase: PhasePreflight, StartedAt: time.Now().UTC()}
		var ref *RefusalError
		if errors.As(err, &ref) {
			pr.Status, pr.Message, pr.CompletedAt = PhaseRefused, ref.Reason, time.Now().UTC()
			r.result.Phases = append(r.result.Phases, pr)
			r.result.Status, r.result.Refusal, r.result.RefusalCode = "refused", ref.Reason, ref.Code
			r.result.Warnings = r.warnings
			r.result.DurationMs = time.Since(start).Milliseconds()
			return r.result, err
		}
		return r.fail(start, pr, err)
	}
	r.result.Platform = r.platform

	switch r.platform {
	case "linux":
		if r.sys == nil {
			return nil, ErrUnsupportedHost
		}
	case "windows":
		if r.winSys == nil {
			return nil, ErrUnsupportedHost
		}
	}

	phases, ok := platformPhases[r.platform]
	if !ok {
		return nil, fmt.Errorf("rebuild: no phase table for platform %q", r.platform)
	}
	for _, p := range phases {
		r.result.PhaseReached = p.phase
		pr := PhaseResult{Phase: p.phase, StartedAt: time.Now().UTC()}
		if r.state.Completed[p.phase] && p.phase != PhasePreflight && p.phase != PhaseValidate {
			pr.Status, pr.Message, pr.CompletedAt = PhaseSkipped, "already completed by an earlier run", time.Now().UTC()
			r.result.Phases = append(r.result.Phases, pr)
			r.result.Resumed = true
			if p.phase == PhaseProvision || p.phase == PhaseRestore {
				if err := r.reattachForResume(ctx); err != nil {
					return r.fail(start, pr, err)
				}
			}
			continue
		}
		r.progress(p.phase, "starting", 0, 0)
		err := p.fn(ctx, r)
		pr.CompletedAt = time.Now().UTC()
		if err != nil {
			var ref *RefusalError
			if errors.As(err, &ref) {
				pr.Status, pr.Message = PhaseRefused, ref.Reason
				r.result.Phases = append(r.result.Phases, pr)
				r.result.Status, r.result.Refusal, r.result.RefusalCode = "refused", ref.Reason, ref.Code
				r.result.Warnings = r.warnings
				r.result.DurationMs = time.Since(start).Milliseconds()
				return r.result, err
			}
			return r.fail(start, pr, err)
		}
		if !r.recorded(p.phase) { // a phase that recordSkipped itself already owns its row
			pr.Status = PhaseCompleted
			r.result.Phases = append(r.result.Phases, pr)
		}
		r.state.Completed[p.phase] = true
		if p.phase != PhasePreflight {
			r.saveState()
		}
		if opts.DryRun && p.phase == PhasePreflight {
			break
		}
	}
	r.result.Status = "completed"
	r.result.Warnings = r.warnings
	r.result.DurationMs = time.Since(start).Milliseconds()
	if !opts.DryRun {
		_ = os.Remove(r.statePath)
		_ = os.RemoveAll(restoreWorkRoot(opts.StateDir))
	}
	return r.result, nil
}

// refusedAtStart is Run's result for options refused before any side effect:
// one refused preflight row and nothing else.
func refusedAtStart(opts Options, start time.Time, ref *RefusalError) (*Result, error) {
	now := time.Now().UTC()
	return &Result{
		SnapshotID: opts.SnapshotID, Target: opts.Target, Identity: opts.Identity,
		Status: "refused", Refusal: ref.Reason, RefusalCode: ref.Code, PhaseReached: PhasePreflight,
		Phases:     []PhaseResult{{Phase: PhasePreflight, Status: PhaseRefused, Message: ref.Reason, StartedAt: now, CompletedAt: now}},
		DurationMs: time.Since(start).Milliseconds(),
	}, ref
}

// reattachForResume dispatches a resumed run's re-mount step to the right
// platform twin: reattach (provision.go, Linux) or winReattach
// (win_provision.go).
func (r *run) reattachForResume(ctx context.Context) error {
	if r.platform == "windows" {
		return r.winReattach(ctx)
	}
	return r.reattach(ctx)
}

// resolvePlatform fetches and schema-checks the layout (moved out of
// preflight.go's old inline block, which both platform preflights used to
// duplicate), refuses a platform/host mismatch, and refuses a resume state
// file written on a different platform/host — all BEFORE any phase runs,
// so a wrong-platform snapshot never triggers a manifest download.
// layout.Assess is deliberately NOT called here — it stays inside each
// platform's own preflight (preflight.go's preflight, win_preflight.go's
// winPreflight), each with a platform-specific refusal message.
func resolvePlatform(ctx context.Context, r *run) error {
	host := hostPlatform()
	if host == "" {
		return ErrUnsupportedHost
	}
	// An integrity expectation issued for another snapshot is refused
	// before anything is downloaded.
	if err := r.opts.Integrity.CheckSnapshot(r.opts.SnapshotID); err != nil {
		return &RefusalError{Reason: err.Error()}
	}
	lay := r.opts.Layout
	if lay == nil {
		var err error
		if lay, err = fetchLayout(ctx, r.opts.Provider, r.opts.SnapshotID, r.opts.Integrity); err != nil {
			return err
		}
	} else if lay.SchemaVersion != layout.SchemaVersion {
		return &RefusalError{Reason: fmt.Sprintf("layout schema version %d is not supported by this helper (supports %d)", lay.SchemaVersion, layout.SchemaVersion)}
	}
	if lay.Platform != host {
		return &RefusalError{Reason: fmt.Sprintf("snapshot platform %q cannot be rebuilt on a %s host", lay.Platform, host)}
	}
	if len(r.state.Completed) > 0 && r.state.Platform != "" && (r.state.Platform != lay.Platform || r.state.HostOS != host) {
		return &RefusalError{Reason: fmt.Sprintf("resume state was written on a %s host for platform %q", r.state.HostOS, r.state.Platform)}
	}
	r.layout = lay
	r.platform = host
	r.state.Platform, r.state.HostOS = lay.Platform, host
	return nil
}

func (r *run) fail(start time.Time, pr PhaseResult, err error) (*Result, error) {
	pr.Status, pr.Message, pr.CompletedAt = PhaseFailed, err.Error(), time.Now().UTC()
	r.result.Phases = append(r.result.Phases, pr)
	r.result.Status, r.result.Error = "failed", err.Error()
	r.result.Warnings = r.warnings
	r.result.DurationMs = time.Since(start).Milliseconds()
	r.saveState() // keeps completed phases for resume
	return r.result, err
}

// recordSkipped is how a phase function reports "nothing to do for this
// target" without failing: it appends its own PhaseSkipped row so the
// phase table keeps every entry of AllPhases for every caller, and the Run
// loop (see recorded) then does not append a second, "completed" row.
func (r *run) recordSkipped(ph Phase, msg string) {
	now := time.Now().UTC()
	r.result.Phases = append(r.result.Phases, PhaseResult{Phase: ph, Status: PhaseSkipped, StartedAt: now, CompletedAt: now, Message: msg})
}

// recorded reports whether the most recent phase row already belongs to ph.
func (r *run) recorded(ph Phase) bool {
	n := len(r.result.Phases)
	return n > 0 && r.result.Phases[n-1].Phase == ph
}

func (r *run) progress(ph Phase, msg string, cur, total int64) {
	if r.opts.Progress != nil {
		r.opts.Progress(ph, msg, cur, total)
	}
}

func (r *run) warn(format string, args ...any) {
	r.warnings = append(r.warnings, fmt.Sprintf(format, args...))
}

func (r *run) loadState() {
	r.state = &runState{SnapshotID: r.opts.SnapshotID, TargetKey: targetKey(r.opts.Target), Completed: map[Phase]bool{}}
	data, err := os.ReadFile(r.statePath)
	if err != nil {
		return
	}
	var s runState
	if json.Unmarshal(data, &s) == nil && s.SnapshotID == r.opts.SnapshotID && s.TargetKey == r.state.TargetKey && s.Plan != nil {
		if s.Completed == nil {
			s.Completed = map[Phase]bool{}
		}
		r.state = &s
		r.result.Plan = s.Plan
		if s.Completed[PhaseRestore] {
			r.result.StateApplied = s.StateApplied
			r.leaveOutClashed(s.Clashed)
		}
		// r.disk is deliberately NOT restored from persisted state: a
		// TargetImage's loop device does not survive across Run() calls
		// (teardown always detaches it, even on failure — see teardown's
		// doc comment), so trusting a persisted device path here would mean
		// mounting a stale or foreign loop device on resume. reattach()
		// always re-derives it (cheap recompute for TargetDisk, a fresh
		// AttachImage for TargetImage) whenever r.disk == "".
	}
}

func (r *run) saveState() {
	r.state.UpdatedAt = time.Now().UTC()
	r.state.Plan = r.result.Plan
	if err := os.MkdirAll(filepath.Dir(r.statePath), 0o700); err != nil {
		return
	}
	data, _ := json.MarshalIndent(r.state, "", "  ")
	tmp := r.statePath + ".tmp"
	if os.WriteFile(tmp, data, 0o600) == nil {
		_ = os.Rename(tmp, r.statePath)
	}
}

// teardown unmounts everything (deepest first, rootMount always last —
// see the run struct's mount-field doc comment), detaches the loop device,
// and removes the system-state staging dir. Errors are warnings: the
// result already carries the outcome.
func (r *run) teardown() {
	r.winTeardown() // Windows hives/letters/folder mounts; r.detach below releases the VHDX
	ctx := context.Background()
	for i := len(r.treeMounts) - 1; i >= 0; i-- {
		if err := r.sys.Unmount(ctx, r.treeMounts[i]); err != nil {
			r.warn("unmount %s: %v", r.treeMounts[i], err)
		}
	}
	r.treeMounts = nil
	if r.rootMount != "" {
		if err := r.sys.Unmount(ctx, r.rootMount); err != nil {
			r.warn("unmount %s: %v", r.rootMount, err)
			r.releaseErr = err
		}
		r.rootMount = ""
	}
	if r.detach != nil {
		if err := r.detach(); err != nil {
			r.warn("detach image: %v", err)
			r.releaseErr = err
		}
		r.detach = nil
	}
	if r.stateStaging != "" {
		_ = os.RemoveAll(r.stateStaging)
		r.stateStaging = ""
	}
}
