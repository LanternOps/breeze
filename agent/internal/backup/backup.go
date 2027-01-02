// Package backup provides backup orchestration for the Breeze agent.
package backup

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/layout"
	"github.com/breeze-rmm/agent/internal/backup/literalpath"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
	"github.com/breeze-rmm/agent/internal/backup/systemstate"
	"github.com/breeze-rmm/agent/internal/backup/vss"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/logging"
)

// log is the package logger. Everything in this package used to call stdlib
// log.Printf, which writes raw text to stderr and so bypassed slog, the log
// file and the log shipper entirely — under a Windows service that stderr is
// NUL, which is why a hung backup produced no diagnostics anywhere (#2790).
// Routing through logging.L also tags every line with component=backup so it
// is filterable via the diagnostic-logs API.
var log = logging.L("backup")

const (
	jobStatusRunning   = "running"
	jobStatusCompleted = "completed"
	jobStatusFailed    = "failed"
	jobStatusSkipped   = "skipped"
	jobStatusStopped   = "stopped"
	// jobStatusPartial is a terminal status for a run that produced a real,
	// restorable snapshot but lost a disproportionate share of the work to
	// per-file failures. Distinct from jobStatusFailed on purpose: the
	// snapshot exists and can be restored from, so anything that treats it as
	// "no backup happened" would be wrong. See classifyCompletionStatus.
	jobStatusPartial = "partial"
)

var errBackupStopped = errors.New("backup stopped")

// ErrPublishLeaseExpired is returned when a server-dispatched run (D18
// §3.1) cannot publish its manifest because the server's publish lease
// (BackupConfig.PublishLeaseExpiresAt, minus the 1h publishMargin) expired
// before upload finished. The server treats a late result past lease
// expiry as failed — returning this distinct, unwrapped-comparable error
// lets logs and tests tell it apart from an ordinary publish failure. No
// manifest is uploaded and nothing is deleted: the partial, manifest-less
// prefix is reclaimed by GC's existing manifest-less-prefix rule.
var ErrPublishLeaseExpired = errors.New("backup publish lease expired before manifest could be published")

// ErrJournalExpiredAtPublish is the same fail-closed rule as
// ErrPublishLeaseExpired but keyed on the checkpoint journal's age for a
// RESUMED run: if journalMaxAge has elapsed by the time upload finishes,
// the server can no longer distinguish this manifest from an abandoned
// resume attempt, so publishing is refused.
var ErrJournalExpiredAtPublish = errors.New("checkpoint journal expired before manifest could be published")

// collectSystemState is a seam over systemstate.CollectSystemStateWithOptions so tests can
// exercise the failure and partial-collection paths deterministically — the
// real collector shells out to OS tools and succeeds on any CI host, which
// would otherwise leave the system-state fail-loud/warning branches uncovered.
var collectSystemState = systemstate.CollectSystemStateWithOptions

// flushRegistryBeforeSnapshot runs immediately before the run's VSS shadow
// copy is created: it writes the loaded registry hives' in-memory changes to
// disk, so the snapshot (and the hives captured from it) includes registry
// writes made just before the backup (#7367). Best effort; a seam so tests
// can order it against snapshot creation.
var flushRegistryBeforeSnapshot = systemstate.FlushRegistryHives

// collectLayout is the seam over layout.Collect (disk layout for bare-metal
// rebuilds, spec §5.2). Same rationale as collectSystemState above.
var collectLayout = layout.Collect

// BackupConfig defines backup configuration settings.
type BackupConfig struct {
	Seed               *SeedConfig
	Provider           providers.BackupProvider
	Paths              []string
	Excludes           []string // Glob exclusion patterns for file-mode backups (see excludeMatcher)
	Retention          int
	VSSEnabled         bool // Windows only: create VSS shadow copy before backup
	SystemStateEnabled bool // Collect system state alongside file backup
	// CaptureSecurityDescriptors captures the NTFS owner/group/DACL (and
	// SACL when SeSecurityPrivilege is available) for every file AND every
	// directory on a Windows run — see sdtable.go. No-op on Linux/macOS
	// (fileSecurity there always returns nil, nil). Off by default; the
	// file and whole-machine managers turn it on — see D-ACL in Part 0 §4.
	CaptureSecurityDescriptors bool
	StagingDir                 string // Base directory for temporary staging (empty = OS temp dir)

	// AgentID identifies the DEVICE this manager is running on, for
	// incremental-dedupe base-snapshot selection (see runBackupIdentity /
	// Snapshot.BackupIdentity). backupIdentity(Provider, Paths) alone
	// distinguishes DESTINATIONS, not devices: two devices backing up to the
	// same bucket with the same configured paths produce the identical
	// string, which is exactly how D6 happened — one device's incremental
	// run picked another device's snapshot as its dedupe base and
	// re-uploaded everything (or worse, would have silently referenced a
	// same-path/size/mtime coincidence as though it were its own data).
	//
	// The caller should populate this from config.Config.AgentID — the
	// agent's enrollment identifier, which is guaranteed non-empty for any
	// enrolled agent (config.IsEnrolled checks AgentID != "") — rather than
	// config.Config.DeviceID, which is left empty on any agent that enrolled
	// before that field existed and never backfills on its own (see its doc
	// comment in internal/config/config.go).
	//
	// Empty (the zero value — e.g. CreateSnapshotContext callers with no
	// manager/device context, or a caller that hasn't wired AgentID through
	// yet) means this run stamps no BackupIdentity onto its own manifest,
	// and previousManifest then refuses to match ANY previous snapshot
	// against it — including one this same process produced earlier under
	// the same empty identity — since an unstamped run cannot prove whose
	// snapshot it is either way. Fail-open to a full backup, the same safe
	// default as every other dedupe failure mode in this package.
	AgentID string

	// AgentVersion is stamped onto a collected system state manifest's
	// CollectorVersion field (see systemstate.SystemStateManifest) so a
	// restore can tell which agent/helper build produced it. The systemstate
	// package itself has no notion of "the agent version" — it collects OS
	// state, not agent identity — so this is wired through BackupConfig the
	// same way AgentID is (see that field's doc comment): the caller
	// populates it from the running binary's version string (e.g. breeze-
	// backup's `version` build var). Empty means the manifest carries no
	// CollectorVersion, e.g. an older caller that hasn't wired this through.
	AgentVersion string

	// VSSProvider overrides where a VSS-enabled run gets its provider from.
	// Nil — the production case, and what every real caller sets — means
	// "use the platform provider", i.e. vss.NewProvider on Windows and no VSS
	// anywhere else. See resolveVSSProvider for the exact resolution.
	//
	// It exists because the snapshot-liveness wiring in RunBackupContext
	// (#3260/#3266: build the shadow-root probe from the live session and hand
	// it to the upload loop) was otherwise unreachable from a test — the only
	// real provider is Windows-only and process-global, so a refactor could
	// drop or misroute that wiring while every liveness unit test still passed
	// and the protection was silently disconnected (#3270).
	//
	// Scoped to the provider ONLY, deliberately. It says nothing about how a
	// session is created, held or released, so the COM-lifetime rewrite of that
	// plumbing (#3269) is free to change the session's shape underneath without
	// touching this field.
	VSSProvider vss.Provider

	// BaseSnapshotID switches this run between server-owned base selection
	// (D18 §3.1) and the legacy bucket-listing previousManifest path. nil
	// means the dispatching server predates the field (legacy mode,
	// unchanged behavior — see exec_backup.go's payload decode). A non-nil
	// pointer to "" means the server explicitly selected no base for this
	// run (full run, no dedupe attempted). A non-nil pointer to a snapshot
	// id means the server selected that snapshot as this run's dedupe base
	// — fetchServerOwnedBase fetches and validates it (D6 identity guard)
	// before use, failing open to a full run on any problem (download
	// error, decode error, or identity mismatch).
	BaseSnapshotID *string

	// PublishLeaseExpiresAt is the deadline (verbatim from the backup_run
	// payload's publishLeaseExpiresAt field) after which this run must not
	// publish snapshots/<id>/manifest.json — see leaseGate. Set for every
	// server-dispatched file/system_image run, base or not (it fences late
	// results server-side too, D18 §3.1). Zero value means the dispatching
	// server predates the field, disabling the check entirely (legacy
	// behavior: publish whenever ready). There is no renewal — this is
	// exactly what the server chose at dispatch time.
	PublishLeaseExpiresAt time.Time

	// JobID is the dispatched backup job (the backup_run payload's jobId).
	// A snapshot attestation names it; empty means the run has no dispatched
	// job to attest for (e.g. an agent.yaml-configured run) and none is made.
	JobID string

	// BaseAttestation is the server's record of the dispatched base's
	// manifest (payload baseAttestation). A server-owned run with a base
	// reuses it only when the downloaded manifest matches this record — see
	// fetchServerOwnedBase.
	BaseAttestation *BaseAttestation
}

// BaseAttestation is the attested key, SHA-256 and size of an incremental
// base's manifest, as the server verified it.
type BaseAttestation struct {
	ManifestKey    string `json:"manifestKey"`
	ManifestSHA256 string `json:"manifestSha256"`
	ManifestSize   int64  `json:"manifestSize"`
}

// BackupJob tracks the state of a backup run.
// JSON tags matter: this struct is serialized into the backup command result's
// `stdout`, and both the server (backupCommandResultSchema / applyBackupCommandResultToJob)
// and the agent's own autoSyncToVault read camelCase fields (`snapshot`,
// `bytesBackedUp`, `filesBackedUp`). Without tags Go emits PascalCase and the
// server can't record snapshot id / size (total_size stays null).
type BackupJob struct {
	seedStopReason string
	LastPhase      string      `json:"-"` // as in "Backup phase started", for the helper's log
	SeedResult     *SeedResult `json:"-"`
	*SeedDecline
	ID          string    `json:"id"`
	StartedAt   time.Time `json:"startedAt"`
	CompletedAt time.Time `json:"completedAt"`
	// Snapshot is nil whenever no snapshot was created — most notably a
	// fail-loud run (D11: e.g. a system-state-only run whose collection
	// errored). `omitempty` is load-bearing, not cosmetic: the API's
	// backupCommandResultSchema models this field as
	// `backupSnapshotResultSchema.optional()` (apps/api/src/routes/backup/
	// resultSchemas.ts), and Zod's `.optional()` accepts a MISSING key but
	// rejects an explicit `null`. Without `omitempty` a failed run's body
	// carries `"snapshot":null`, which 400s the whole result at the API and
	// discards the real failure reason (Stderr/job.Error) the job otherwise
	// carried correctly — see TestBackupJob_FailedRunJSON_OmitsNullSnapshot
	// and TestMarshalBackupRunResultFailedSystemImageRunOmitsNullSnapshot.
	Snapshot      *Snapshot `json:"snapshot,omitempty"`
	FilesBackedUp int       `json:"filesBackedUp"`
	UploadedBytes *int64    `json:"uploadedBytes,omitempty"`
	BytesBackedUp int64     `json:"bytesBackedUp"`
	Status        string    `json:"status"`
	// Error is the agent's internal failure record. It is NOT the wire failure
	// carrier: marshaling a non-nil `error` interface yields `{}`, and the
	// server's backupCommandResultSchema doesn't read an `error` field anyway.
	// On failure RunBackupWithExcludes returns the error separately, marshalResult
	// routes it to the command result's stderr, and the server reads the reason
	// from `result.error || result.stderr` (routes/agentWs.ts). Keep this field
	// for in-process inspection (e.g. autoSyncToVault) only.
	Error error `json:"error,omitempty"`
	// Warning is a non-fatal completion note surfaced to the server (the
	// backupCommandResultSchema `warning` field → the job's errorLog → UI). Used
	// when a run completes but is degraded — e.g. a partial system-state
	// collection where some artifact classes failed — so a partial system_image
	// backup doesn't silently present as a full, restorable capture.
	Warning string `json:"warning,omitempty"`
	// ErrorCount is the number of per-file upload failures in a PARTIALLY
	// successful run (some files uploaded, some skipped/stalled/exhausted).
	// 0 on a clean run. Carried in the command result JSON so the server can
	// persist it to the job's error_count column alongside the Warning text —
	// without it a partial snapshot presents server-side as a green job with
	// zero errors.
	ErrorCount          int                              `json:"errorCount,omitempty"`
	VSSMetadata         *vss.VSSMetadata                 `json:"vssMetadata,omitempty"`         // nil when VSS was not used
	SystemStateManifest *systemstate.SystemStateManifest `json:"systemStateManifest,omitempty"` // nil when system state was not collected
	// LayoutManifest is the disk layout captured for bare-metal rebuilds
	// (snapshots/<id>/layout.json). nil on file-only runs and when capture
	// failed. BareMetal is the guard verdict for that layout; on capture
	// failure it is non-nil with Restorable=false and the error as the reason,
	// so the server never mistakes "unknown" for "restorable".
	LayoutManifest *layout.Manifest      `json:"layoutManifest,omitempty"`
	BareMetal      *layout.Restorability `json:"bareMetal,omitempty"`
	// ReferencedFiles/ReferencedBytes count how much of FilesBackedUp/
	// BytesBackedUp this run satisfied by referencing an older snapshot's
	// object instead of re-uploading (see decideFile / isReferenceEntry).
	// FilesBackedUp/BytesBackedUp keep their existing meaning — "protected
	// by this snapshot" (total) — these two fields say how much of that
	// total was dedupe savings. Both 0 on a full backup (no previous
	// manifest was usable) or any run predating incremental backups.
	ReferencedFiles int   `json:"referencedFiles,omitempty"`
	ReferencedBytes int64 `json:"referencedBytes,omitempty"`
	// Attestation is the snapshot attestation statement over the control
	// objects this run published (see attestation.go). Omitted when the run
	// published no manifest, has no dispatched job, or could not vouch for
	// every control object in the snapshot (a Warning then says why).
	Attestation *AttestationEnvelope `json:"attestation,omitempty"`
	// Metadata carries only the manifest format marker, and only when the run
	// stored its manifest in parts (see markManifestFormat). The server keeps
	// it with the snapshot. It must stay far below the helper's 4 KiB limit
	// for bulk fields, so put nothing else here.
	Metadata map[string]any `json:"metadata,omitempty"`
}

// BackupManager orchestrates on-demand backups. Backup scheduling is owned by
// the server: the API fans a policy out per selection and dispatches
// backup_run commands, which the helper executes via RunBackupWithExcludes.
// There is deliberately no agent-local scheduler (#2452).
type BackupManager struct {
	readSecurity       func(string) ([]byte, error) // Per-manager substitute for fileSecurity in tests.
	seedJournalForTest string                       // Per-manager fixture, deliberately outside BackupConfig.
	limits             manifestLimits               // Per-manager manifest sizes for in-memory tests.
	config             BackupConfig

	mu         sync.Mutex
	jobRunning bool
	jobCancel  context.CancelFunc
	jobDoneCh  chan struct{}
	progressFn ProgressFn
}

// SetProgressFn registers a callback invoked with files/bytes-done-vs-total
// as RunBackupContext's snapshot upload loop progresses (throttled — see
// progressThrottle in snapshot.go). Pass nil to stop reporting. The helper's
// backup_run handler calls this on whichever manager instance actually runs
// the command — including ephemeral payload-built managers — right before
// invoking RunBackupContext, since there is no other reference to a
// long-lived manager for those runs.
func (m *BackupManager) SetProgressFn(fn ProgressFn) {
	m.mu.Lock()
	m.progressFn = fn
	m.mu.Unlock()
}

// NewBackupManager creates a new BackupManager.
func NewBackupManager(config BackupConfig) *BackupManager {
	return &BackupManager{
		config: config,
	}
}

// GetProvider returns the configured backup provider.
func (m *BackupManager) GetProvider() providers.BackupProvider {
	return m.config.Provider
}

// GetPaths returns the configured backup source paths.
// GetAgentID returns the device identity stamped into manifests for
// incremental-dedupe base selection (BackupConfig.AgentID).
func (m *BackupManager) GetAgentID() string {
	return m.config.AgentID
}

func (m *BackupManager) GetPaths() []string {
	return m.config.Paths
}

// GetExcludes returns the configured file-exclusion glob patterns
// (BackupConfig.Excludes). RunBackupContext's excludes parameter overrides
// this per-run when non-nil (#2418); this is the config-level fallback.
func (m *BackupManager) GetExcludes() []string {
	return m.config.Excludes
}

// GetRetention returns the configured retention count. It is retained for
// config-shape compatibility only: agent-side retention pruning has been
// removed entirely (D18 §3.5) — the server is the sole retention/GC
// authority. This value drives no behavior anywhere in this package.
func (m *BackupManager) GetRetention() int {
	return m.config.Retention
}

// GetBaseSnapshotID returns the server-selected incremental-dedupe base for
// this run (D18 §3.1): nil in legacy mode, a pointer to "" for an
// explicit full run, a pointer to a snapshot id otherwise.
func (m *BackupManager) GetBaseSnapshotID() *string {
	return m.config.BaseSnapshotID
}

// GetJobID returns the dispatched backup job this manager runs for ("" when
// none was dispatched).
func (m *BackupManager) GetJobID() string {
	return m.config.JobID
}

// GetBaseAttestation returns the server's attestation of the dispatched
// base's manifest, or nil.
func (m *BackupManager) GetBaseAttestation() *BaseAttestation {
	return m.config.BaseAttestation
}

// GetPublishLeaseExpiresAt returns the deadline this run must publish its
// manifest by (zero value = no lease, legacy server).
func (m *BackupManager) GetPublishLeaseExpiresAt() time.Time {
	return m.config.PublishLeaseExpiresAt
}

// GetStagingDir returns the configured staging base directory, or an empty
// string if none is set (callers should pass "" to os.MkdirTemp to use the
// OS default temp directory).
func (m *BackupManager) GetStagingDir() string {
	return m.config.StagingDir
}

// GetSystemStateEnabled reports whether this manager collects system state
// (system_image mode) alongside/instead of file paths.
func (m *BackupManager) GetSystemStateEnabled() bool {
	return m.config.SystemStateEnabled
}

// GetCaptureSecurityDescriptors reports whether this manager captures the
// NTFS security descriptor of every file and directory (Windows runs;
// a no-op elsewhere — see BackupConfig.CaptureSecurityDescriptors).
func (m *BackupManager) GetCaptureSecurityDescriptors() bool {
	return m.config.CaptureSecurityDescriptors
}

// GetVSSEnabled reports whether this manager creates a VSS shadow copy
// before a file-mode backup (Windows only; see BackupConfig.VSSEnabled).
func (m *BackupManager) GetVSSEnabled() bool {
	return m.config.VSSEnabled
}

// resolveVSSProvider decides whether a run takes the VSS path, and with which
// provider. The second return is the whole gate: false means "no shadow copy
// this run" and the caller skips the block entirely.
//
// An injected BackupConfig.VSSProvider bypasses the runtime.GOOS check on
// purpose. That check is not a statement about the platform, it is a statement
// about the only provider that used to be reachable here: vss.NewProvider
// compiles to a stub off Windows, and calling it there would fail every run
// with ErrVSSNotSupported and stamp a spurious "VSS failed" warning onto the
// job. Supplying a provider is the caller asserting it works on this host, so
// re-deriving that answer from GOOS would just make the seam unusable off
// Windows — which is exactly the platform the wiring needs to be testable on.
// Nothing in production sets the field, so the production decision is
// unchanged.
func (m *BackupManager) resolveVSSProvider() (vss.Provider, bool) {
	if !m.config.VSSEnabled {
		return nil, false
	}
	if m.config.VSSProvider != nil {
		return m.config.VSSProvider, true
	}
	if runtime.GOOS != "windows" {
		return nil, false
	}
	return vss.NewProvider(vss.DefaultConfig()), true
}

// Stop cancels an in-flight backup job and waits for it to unwind. It reports
// whether a job was actually running (false = nothing to stop).
func (m *BackupManager) Stop() bool {
	m.mu.Lock()
	if !m.jobRunning {
		m.mu.Unlock()
		return false
	}
	jobCancel := m.jobCancel
	jobDoneCh := m.jobDoneCh
	m.mu.Unlock()

	log.Info("stopping backup manager")
	if jobCancel != nil {
		jobCancel()
	}
	if jobDoneCh != nil {
		<-jobDoneCh
	}
	m.mu.Lock()
	if m.jobDoneCh == jobDoneCh {
		m.jobCancel = nil
		m.jobDoneCh = nil
	}
	m.mu.Unlock()
	log.Info("backup manager stopped")
	return true
}

// RunBackup triggers an immediate backup run using the configured exclusion
// patterns.
func (m *BackupManager) RunBackup() (*BackupJob, error) {
	return m.RunBackupWithExcludes(nil)
}

// RunBackupWithExcludes triggers an immediate backup run. A non-nil excludes
// slice overrides the configured exclusion patterns for this run only (an
// empty non-nil slice disables exclusions); nil falls back to the config
// excludes. Server-dispatched backup_run commands pass their policy excludes
// here (#2418). It delegates to RunBackupContext with a background context
// (no external cancellation source, same as before RunBackupContext existed).
func (m *BackupManager) RunBackupWithExcludes(excludes []string) (*BackupJob, error) {
	return m.RunBackupContext(context.Background(), excludes)
}

// A non-nil policy replaces the configured defaults, even when empty.
func (m *BackupManager) runExcludes(excludes []string) []string {
	if excludes == nil {
		return m.config.Excludes
	}
	return excludes
}

// RunBackupContext is identical to RunBackupWithExcludes except the run's
// internal context is derived from the caller-supplied ctx (via
// context.WithCancel) instead of context.Background(). This lets an external
// cancellation source — e.g. the breeze-backup helper's commandCanceller,
// tracking a server-dispatched backup_run's commandID — abort an in-flight
// run the same way Stop() does, even for ephemeral per-command managers that
// never go through Stop() (#2452 follow-up: backup_stop must actually cancel
// payload-manager runs, not just agent.yaml-manager runs).
func (m *BackupManager) RunBackupContext(ctx context.Context, excludes []string) (*BackupJob, error) {
	if os.Getenv("BREEZE_BACKUP_FILE_PASS") == "inmemory" {
		return m.runWithPass(ctx, excludes, nil)
	}
	run := &streamRun{}
	if ctx != nil {
		run.consume, _ = ctx.Value(resultConsumerKey{}).(func(*BackupJob, error, ResultFileIndex))
		run.budget, _ = ctx.Value(spillBudgetKey{}).(int)
	}
	return m.runWithPass(ctx, excludes, run)
}

func (m *BackupManager) runWithPass(ctx context.Context, excludes []string, stream *streamRun) (out *BackupJob, runErr error) {
	ctx, release, err := AcquireExecution(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	excludes = m.runExcludes(excludes)
	if m.config.Provider == nil {
		return nil, errors.New("backup provider is required")
	}
	// A system-state-only run (system_image mode) legitimately has no file
	// paths — the collected system-state staging dir is appended to
	// backupPaths below and becomes the entire snapshot. Only require file
	// paths when system-state collection is off.
	if len(m.config.Paths) == 0 && !m.config.SystemStateEnabled {
		return nil, errors.New("backup paths are required")
	}
	if ctx == nil {
		ctx = context.Background()
	}

	m.mu.Lock()
	if m.jobRunning {
		m.mu.Unlock()
		return nil, errors.New("backup already running")
	}
	m.jobRunning = true
	runCtx, cancel := context.WithCancel(ctx)
	jobDoneCh := make(chan struct{})
	m.jobCancel = cancel
	m.jobDoneCh = jobDoneCh
	m.mu.Unlock()
	defer func() {
		cancel()
		close(jobDoneCh)
		m.mu.Lock()
		if m.jobDoneCh == jobDoneCh {
			m.jobCancel = nil
			m.jobDoneCh = nil
		}
		m.jobRunning = false
		m.mu.Unlock()
	}()

	cfg := m.config.Seed
	if cfg == nil || cfg.Block == nil || !cfg.Block.AutoSlice {
		return m.runPassAttempt(runCtx, excludes, stream, false)
	}
	// A requested stop cancels the entire incremental, including any
	// ordinary fallback. Only a budget stop leaves publication live.
	defer registerSeedStop(runCtx, cancel)()
	// Keep the same job lock, stop signal and writer reservation. Finish closing
	// the trial (including VSS, journal and spool) before an ordinary retry.
	var retry *streamRun
	if stream != nil {
		fresh := *stream
		out, runErr = m.runPassAttempt(runCtx, excludes, stream, false)
		if !stream.retryOrdinary {
			return out, runErr
		}
		fresh.takenOverID, fresh.priorAttempt = stream.takenOverID, out
		retry = &fresh
	}
	if budget, ok := unwrapProvider(m.config.Provider).(seedBudgetController); ok {
		budget.DisableSeedBudget()
	}
	log.Info("Breeze could not split this backup into slices. Continuing with an ordinary backup.")
	return m.runPassAttempt(runCtx, excludes, retry, true)
}

func (m *BackupManager) runPassAttempt(runCtx context.Context, excludes []string, stream *streamRun, declined bool) (out *BackupJob, runErr error) {
	job := &BackupJob{
		UploadedBytes: new(int64),
		ID:            newJobID(),
		StartedAt:     time.Now().UTC(),
		Status:        jobStatusRunning,
	}
	// Capture the trial state before workspace selection can switch to memory.
	var takenOverID string
	if declined && stream != nil {
		takenOverID = stream.takenOverID
		prior := stream.priorAttempt
		job.ID, job.StartedAt = prior.ID, prior.StartedAt
		*job.UploadedBytes = *prior.UploadedBytes
	}
	if cfg := m.config.Seed; cfg != nil && cfg.Block != nil {
		job.SeedResult = &SeedResult{Block: cfg.Block}
		if declined {
			job.SeedDecline = &SeedDecline{SeedDeclinedReason: SeedDeclineOrdinaryRun}
			if stream != nil {
				stream.dropSeed = true
			}
		}
	}
	backupPaths, _ := walkRoots(m.config.Paths, nil)
	log.Info("backup run starting",
		"jobId", job.ID,
		"paths", strings.Join(backupPaths, string(os.PathListSeparator)),
		"excludeCount", len(excludes),
		"vssEnabled", m.config.VSSEnabled,
		"systemStateEnabled", m.config.SystemStateEnabled,
		"retention", m.config.Retention,
	)
	stopBackupRun := func() (*BackupJob, error) {
		job.Status = jobStatusStopped
		job.CompletedAt = time.Now().UTC()
		job.Error = errBackupStopped
		return job, errBackupStopped
	}

	// Whole-run progress keepalive. The long pre-upload phases below (VSS
	// creation up to 10min, system-state collection,
	// previous-manifest download) emit no progress of their own, so the API's
	// stale-progress reaper would treat a healthy job as dead and fail it
	// before the first byte uploads. Capture the callback up front and heartbeat
	// every progressKeepaliveInterval from run start until the upload loop's own
	// live-counter keepalive takes over. Best-effort/fire-and-forget, matching
	// the existing progress sends. The stop func is idempotent and joins the
	// goroutine (no leak); the defer is a safety net for every early return, and
	// it is stopped explicitly before the upload loop so the two keepalives
	// never emit concurrently.
	m.mu.Lock()
	progressFn := m.progressFn
	m.mu.Unlock()
	if prior := *job.UploadedBytes; prior > 0 && progressFn != nil {
		report := progressFn
		progressFn = func(p RunProgress) {
			total := prior
			if p.UploadedBytes != nil {
				total += *p.UploadedBytes
			}
			p.UploadedBytes = &total
			report(p)
		}
	}
	// Inventory and writer waits can emit alongside this ticker. Preserve the callback's
	// single-caller contract while retaining liveness during a slow walk.
	var reporting seedReporting
	phases := runPhases{jobID: job.ID, report: progressFn, reporting: &reporting}
	if cfg := m.config.Seed; cfg != nil && cfg.Block != nil {
		phases.inventoryAfterWait = cfg.Block.SliceKind != "reconcile"
	}
	defer func() { job.LastPhase = phases.finish() }()
	if progressFn != nil {
		progressFn = phases.progress
	}
	if writer, ok := unwrapProvider(m.config.Provider).(interface{ SetWriterWaitDeadline(func(time.Time)) }); ok {
		writer.SetWriterWaitDeadline(phases.wait)
		defer writer.SetWriterWaitDeadline(nil)
	}
	if m.config.BaseSnapshotID != nil && *m.config.BaseSnapshotID != "" {
		phases.start("preparing")
	}
	stopRunKeepalive := startRunKeepalive(runCtx, progressFn)
	defer stopRunKeepalive()

	// Checkpoint journal: keyed by destination identity (provider kind +
	// endpoint/bucket/path + the *configured* source paths — never the
	// VSS-rewritten or system-state-staging paths in backupPaths, which are
	// ephemeral per run and would defeat identity matching across runs).
	// The journal dir comes from protectedJournalDir:
	// a root-owned per-user/agent dir — NEVER the world-writable OS temp dir
	// (a deterministic root-owned filename there is a symlink/tamper surface;
	// a forged journal can trigger remote snapshot cleanup or silent file
	// skips). If no secure dir exists, the run simply doesn't journal: resume
	// is an optimization, never worth a world-writable root-owned write.
	journalDir, located := m.protectedJournalDir()
	var journalRoot *os.Root
	var rootErr error
	seedRun := !declined && m.config.Seed != nil && m.config.Seed.Block != nil
	trial := seedRun && m.config.Seed.Block.AutoSlice
	stage := m.GetStagingDir()
	separateJournal := !seedRun && filepath.IsAbs(stage) && !isWithinDir(stage, journalDir) && !isWithinDir(journalDir, stage)
	warnFull := sync.OnceFunc(func() {
		appendWarning(job, fmt.Sprintf("The disk holding the checkpoint folder %s is full. An interrupted backup will start over. Free up space on that disk.", journalDir))
	})
	if located {
		journalRoot, rootErr = openPrivateRoot(journalDir, seedRun)
		if rootErr == nil {
			defer func() { _ = journalRoot.Close() }()
		} else if separateJournal && localDiskFull(rootErr) {
			warnFull()
		} else if !seedRun {
			appendWarning(job, fmt.Sprintf("Cannot use the checkpoint folder %s. An interrupted backup will start over. Ask your administrator to check folder ownership and permissions for the backup service.", journalDir))
			log.Warn("checkpoint folder unavailable, proceeding without resume support", "path", journalDir, "error", rootErr)
		}
	} else if !seedRun {
		log.Warn("no secure checkpoint journal directory available, proceeding without resume support")
	}
	var journal *snapshotJournal
	var resumedJournal bool
	// Uploads still need staging when streaming falls back to memory.
	if stage := m.GetStagingDir(); strings.TrimSpace(stage) != "" {
		if err := os.MkdirAll(stage, 0700); err != nil {
			log.Warn("could not prepare backup staging directory", "path", stage, "error", err)
		}
	}
	// Staged upload copies an interrupted run left behind.
	sweepStaleStagedCopies(m.config.StagingDir, staleStagingAge)

	failRun := func(err error) (*BackupJob, error) {
		job.Status = jobStatusFailed
		job.CompletedAt = time.Now().UTC()
		job.Error = err
		return job, err
	}
	scratch, ephemeral, releaseScratch, err := newBackupScratch()
	if err != nil {
		return failRun(err)
	}
	defer releaseScratch()
	runCtx = context.WithValue(runCtx, backupScratchKey{}, scratch)
	if strings.TrimSpace(stage) != "" {
		runCtx = context.WithValue(runCtx, uploadCopyDirKey{}, stage)
	}
	var seedDir *seedState
	// A seed requires persistent inventory. An ordinary run can skip
	// retiring old seed state when the journal folder is unavailable.
	declineTrial := func(err error) (*BackupJob, error) {
		if trial && runCtx.Err() == nil {
			stream.retryOrdinary = true
		}
		return failRun(err)
	}
	if seedRun && rootErr != nil {
		return declineTrial(rootErr)
	}
	if cfg := m.config.Seed; cfg != nil && !declined && rootErr == nil {
		if cfg.Block != nil && stream == nil {
			return failRun(errors.New("seed requires streaming file pass"))
		}
		seedDir, err = m.beginSeedRun(cfg, stream)
		if err != nil {
			return declineTrial(err)
		}
		if seedDir != nil {
			// Storage acceptance does not imply promotion. The next dispatch
			// may still need this inventory for reconciliation.
			defer seedDir.close()
		}
	}
	var fallback bool
	var selectionErr error
	pass, reason := "inmemory", "BREEZE_BACKUP_FILE_PASS=inmemory"
	if stream != nil {
		owner := stream
		defer func() {
			// Delivery is final. Cleanup cannot revoke an already built result.
			if !fallback {
				if err := owner.close(); err != nil {
					log.Warn("failed to close backup workspace", "error", err)
				}
			}
		}()
		defer func() {
			if out == nil {
				return
			}
			if fallback {
				if owner.consume != nil {
					owner.consume(out, runErr, nil)
				}
				return
			}
			if classified := owner.workspace.spoolError(runErr); errors.Is(classified, extsort.ErrDiskFull) {
				out, runErr = failRun(classified)
			}
			if trial && out.Snapshot == nil && !owner.result.publishing &&
				(errors.Is(runErr, extsort.ErrDiskFull) || manifestLimitOf(runErr) != nil || errors.Is(runErr, errTrialUnavailable)) {
				// A stop during cleanup ends the job before the ordinary pass.
				owner.retryOrdinary = runCtx.Err() == nil
				if !owner.retryOrdinary {
					out, runErr = stopBackupRun()
				}
			}
			if !owner.retryOrdinary {
				owner.deliver(out, runErr)
			}
		}()
		free := fileSpoolFreeSpace
		if trial {
			free = trialFreeSpace(free)
		}
		stream.workspace, selectionErr = openFileSpool(m.GetStagingDir(), 0, free, stream.spill)
		if selectionErr == nil {
			if !ephemeral {
				stream.workspace.publicationDir = scratch
			}
			selectionErr = stream.prepare(runCtx, m, journalRoot)
			if stream.dropSeed && seedDir != nil {
				if trial {
					return declineTrial(errTrialUnavailable)
				}
				job.SeedResult.StopReason = "base_unavailable"
				if err := m.declineSeed(seedDir); err != nil {
					return failRun(err)
				}
				seedDir = nil
			}
		}
		if err := runCtx.Err(); err != nil {
			selectionErr = err
		}
		if selectionErr != nil && seedDir != nil && runCtx.Err() == nil {
			if errors.Is(selectionErr, errAutoCheckpointBase) {
				return failRun(selectionErr)
			}
			return declineTrial(selectionErr)
		}
		if fallback = fallbackOnWorkspaceError(selectionErr); fallback {
			// Release the projection and any temporary base before the fallback
			// starts, including the process-wide limit installed on first spill.
			warnWorkspaceFallback(selectionErr, owner.close())
			owner.base = nil
			stream = nil
			reason = "workspace unavailable"
		} else {
			pass, reason = "streaming", "default"
		}
	}
	log.Info("selected backup file pass", "pass", pass, "reason", reason)
	if selectionErr != nil && !fallback {
		return stopBackupRun()
	}
	// journalDirsForExclude is threaded into both file passes
	// below so the walker never backs up this run's own checkpoint-journal
	// files (or another run's, sharing the same directory) as ordinary
	// content — see collectBackupFilesFromPaths's journalDirs doc comment
	// and #5581. Holds the literal journal and staging directories when resolved,
	// even if opening the journal itself failed (the directory can still
	// hold OTHER journal files, e.g. from a concurrent run with a different
	// destination identity); VSS-shadow-rewritten forms are
	// appended below once vssSession is known (a VSS run's walker only ever
	// visits shadow-copy paths, never the literal ones — see that block's
	// comment). Also skip this run’s private scratch directory.
	journalDirsForExclude := m.runExclusions(runCtx)
	if journalRoot != nil {
		var journalErr error
		journal, resumedJournal, journalErr = openRunJournal(journalRoot, journalIdentity(m.config.Provider, m.config.Paths), journalMaxAge, stream)
		if journalErr != nil {
			if stream != nil && (errors.Is(journalErr, extsort.ErrDiskFull) || !separateJournal && localDiskFull(journalErr)) {
				return failRun(localWriteError(journalErr))
			}
			if separateJournal && localDiskFull(journalErr) {
				warnFull()
			}
			// A journal is a best-effort checkpoint, never a correctness
			// requirement: degrade to a journal-less run rather than failing
			// the backup over it.
			log.Warn("failed to open checkpoint journal, proceeding without resume support", "error", journalErr.Error())
			journal = nil
		}
	}
	// The journal is now open earlier than it used to be (before VSS/scan,
	// P2 fix) — a stop/failure between here and createSnapshotWithProgress's
	// call site (VSS ctx cancellation, a scan/system-state failure, the
	// resume-shortcut's own early returns) would otherwise leak the open
	// file descriptor and leave an unresolved journal on disk. journalOwned
	// flips true only once the journal's fd lifecycle has been handed off
	// (to createSnapshotWithProgress, or resolved directly by the
	// resume-shortcut's own Complete() call below); every other exit path
	// closes it here via Abandon() (idempotent alongside Complete() — both
	// just Close() the file; a resumable journal with zero new entries is
	// harmless to leave for pickup on the next run).
	if separateJournal && journal != nil {
		journal.onFull = warnFull
	}
	journalOwned := false
	if journal != nil {
		defer func() {
			if !journalOwned {
				journal.Abandon()
			}
		}()
	}
	// readOnlyCompletion: a brokered writer resumed a journaled snapshot the
	// control plane has already published — this run may only report it.
	readOnlyCompletion := false
	dispatched := ""
	if journal != nil {
		if m.config.BaseSnapshotID != nil {
			dispatched = *m.config.BaseSnapshotID
		}
		if issuer, brokered := snapshotIDIssuerOf(m.config.Provider); brokered {
			readOnly, bindErr := m.bindBrokeredJournal(runCtx, journal, issuer, dispatched)
			switch {
			case errors.Is(bindErr, errJournalUnusable):
				warnJournalUnusable(job, bindErr, journal.onFull)
				journal.Abandon()
				journal = nil
			case bindErr != nil:
				job.Status = jobStatusFailed
				job.CompletedAt = time.Now().UTC()
				job.Error = bindErr
				return job, job.Error
			default:
				readOnlyCompletion = readOnly
			}
		} else if err := journal.BindRun(m.config.JobID, dispatched); errors.Is(err, errJournalUnusable) {
			warnJournalUnusable(job, err, journal.onFull)
			journal.Abandon()
			journal = nil
		} else if err != nil {
			log.Warn("failed to bind checkpoint journal to this run", "error", err.Error())
		}
	}
	if journal != nil {
		resumedJournal = journal.resumed
		// Reopening the journal binds it to this job. Restore the takeover
		// for both manifest checks, including the in-memory uploader's.
		if trial && journal.ContinuedFromOtherJob() {
			stream.takenOverID = journal.snapshotID
		} else if resumedJournal && takenOverID != "" && journal.snapshotID == takenOverID {
			journal.continuedFromOtherJob = true
		}
		if what := journal.DiscardedOtherRun(); what != "" {
			appendWarning(job, warnJournalDiscardedOtherRun+": an interrupted run's checkpoint for a different "+what+" was discarded; this run started a new snapshot")
		}
		if staleID, ok := journal.StaleSnapshotID(); ok {
			// StaleSnapshotID covers both an actually-stale (>journalMaxAge)
			// journal and the (near-impossible) identity-mismatch case — see
			// openRunJournal — so the message below is deliberately
			// generic rather than claiming a specific cause. The agent no
			// longer cleans up the STALE JOURNAL'S remote prefix itself
			// (D18 §3.5): that prefix belongs to a PRIOR, different run
			// (not this run's own in-progress prefix, which is the only
			// exception §3.5 keeps — see abortStopped/abortSourceGone in
			// snapshot.go), so it is simply dropped and GC's existing
			// manifest-less-prefix rule reclaims it.
			log.Warn("discarding unusable checkpoint journal",
				"snapshotId", staleID,
				"maxAge", journalMaxAge.String(),
			)
		}
		if journal.DiscardedOldFormat() {
			appendWarning(job, warnJournalDiscardedOldFormat+": an interrupted run's checkpoint from an earlier helper version was discarded; this run started a new snapshot")
		}
		if separateJournal && journal.tailFull {
			warnFull()
		} else if journal.CheckpointingDisabled() {
			appendWarning(job, warnJournalCheckpointingDisabled+": the interrupted run's checkpoint is damaged and could not be repaired, often because the disk is full; this run resumed from it but records no new progress")
		}
		if resumedJournal {
			log.Info("resuming interrupted backup from checkpoint journal",
				"snapshotId", journal.snapshotID,
				"resumedBytes", journal.ResumedBytes(),
			)
		}
	}

	// Resume-with-already-published-manifest, checked BEFORE any source
	// scanning (P2 fix): a resumed run whose manifest is already published
	// must report success even if the configured source has since vanished
	// — the len(files)==0 exits later in this function (and in
	// createSnapshotWithProgress) must never get a chance to fail this run
	// first. Only confirmed absence or a brokered manifest that cannot
	// belong to this job permits a writable run to continue. Read errors
	// still fail closed (see fetchPublishedManifest).
	if journal != nil && resumedJournal {
		resumePrefix := path.Join(snapshotRootDir, journal.snapshotID)
		existing, existingDigest, fetchErr := journal.adoptManifest(runCtx, m.config.Provider, m.config.JobID, stream)
		if fetchErr != nil {
			job.Status = jobStatusFailed
			job.CompletedAt = time.Now().UTC()
			job.Error = fmt.Errorf("resume check failed, refusing to guess whether %s was already published: %w", resumePrefix, fetchErr)
			return job, job.Error
		}
		if existing != nil {
			var count int
			if stream == nil {
				count = len(existing.Files)
			} else {
				count = stream.result.index.Len()
			}
			if r := job.SeedResult; r != nil && r.Block.AutoSlice && (existing.ID != journal.snapshotID ||
				r.Block.BaseSnapshotID == nil || existing.BaseSnapshotID != *r.Block.BaseSnapshotID ||
				existing.CoverageKind == selectionComplete || existing.CoverageKind == "" && existing.Coverage != nil) {
				return failRun(errors.New("the saved backup does not match this request. Breeze stopped before replacing it. Start a new backup"))
			}
			if job.SeedResult != nil && existing.CoverageKind != "" {
				if err := job.SeedResult.adopt(seedDir, existing, count); err != nil {
					return failRun(err)
				}
			}
			log.Info("resume: manifest already published, skipping the entire run",
				"snapshotId", existing.ID,
				"files", count,
			)
			if err := journal.Complete(); err != nil {
				log.Warn("failed to remove completed checkpoint journal", "error", err.Error())
			}
			journalOwned = true
			job.Status = jobStatusCompleted
			if existing.CoverageKind == selectionComplete && job.SeedResult != nil {
				job.ErrorCount = job.SeedResult.adoptErrors
				for _, warning := range job.SeedResult.adoptKept {
					appendWarning(job, warning)
				}
				if job.SeedResult.adoptPartial {
					job.Status = jobStatusPartial
				}
			}
			job.CompletedAt = time.Now().UTC()
			job.Snapshot = existing
			job.markManifestFormat()
			if r := job.SeedResult; r != nil && !declined && r.Block.AutoSlice && existing.CoverageKind == "" {
				r.Fit = true
			}
			job.FilesBackedUp = count
			job.BytesBackedUp = existing.Size
			if stream != nil {
				job.ReferencedFiles, job.ReferencedBytes = stream.result.references, stream.result.referencedBytes
			} else {
				for _, f := range existing.Files {
					// A content-less entry (symlink/dir) is never a reference —
					// isReferenceEntry already guards on BackupPath=="", this is
					// belt-and-suspenders against the same miscount (review
					// finding, PR #5520).
					if f.HasContent() && isReferenceEntry(f, existing.ID) {
						job.ReferencedFiles++
						job.ReferencedBytes += f.Size
					}
				}
			}
			// The checkpoint's header stays readable in memory after
			// Complete removed the file.
			m.attestAdoptedSnapshot(runCtx, job, journal, existing, existingDigest)
			return job, nil
		}
		// No publication for this job. A writable run proceeds to
		// VSS/scan/upload normally, reusing this SAME journal (no second
		// open) all the way down to createSnapshotWithProgress's call site.
	}
	if readOnlyCompletion {
		// This session surrendered its fresh ID. Retire only the local
		// checkpoint so the next dispatch keeps its own reservation.
		if err := journal.Complete(); err != nil {
			log.Warn("Breeze could not remove the old checkpoint. Check the backup folder permissions before retrying.", "error", err)
		}
		journalOwned = true
		return failRun(errors.New("this backup did not save today's changes: it tried to continue an earlier backup that was already finished. The next scheduled backup starts fresh. Run a backup now to protect today's changes"))
	}
	if _, brokered := snapshotIDIssuerOf(m.config.Provider); !brokered && journal.VerifyStoredEntries() && m.config.JobID != "" {
		// A direct writer may share the same journal identity, but it
		// cannot confirm that the server still permits replacement.
		if err := journal.restartFresh(); err != nil {
			warnJournalUnusable(job, err, journal.onFull)
			journal.Abandon()
			journal = nil
		} else if err := journal.BindRun(m.config.JobID, dispatched); err != nil {
			log.Warn("Breeze could not save the new checkpoint. A retry may repeat work. Check the checkpoint folder.", "error", err)
		}
		resumedJournal = false
	}
	if fence, ok := writerFenceOf(m.config.Provider); ok {
		// An earlier writer of this snapshot (a redelivered or continued
		// job) is waited out once, here, before any file's own deadline
		// starts — not inside the first file's upload.
		if err := fence.AwaitWriteAccess(runCtx); err != nil {
			if runCtx.Err() != nil {
				return stopBackupRun()
			}
			job.Status = jobStatusFailed
			job.CompletedAt = time.Now().UTC()
			job.Error = fmt.Errorf("%w: %w", errWriterStillActive, err)
			return job, job.Error
		}
	}
	if journal != nil && resumedJournal {
		// Temporary upload files an interrupted attempt left under this
		// snapshot's files/ tree (local destinations write one per upload).
		// Only here, after the checks above: a published snapshot is never
		// swept, since nothing would upload a wrongly removed object again.
		// And only files/: every object there ends in ".gz" and no temporary
		// name does, while an object elsewhere can carry a temporary name
		// (a system-state artifact keeps the name it was collected under).
		// Leftovers outside files/ stay until the prefix is deleted.
		if sw, ok := m.config.Provider.(providers.StaleUploadSweeper); ok {
			if n, err := sw.SweepStaleUploads(path.Join(snapshotRootDir, journal.snapshotID, snapshotFilesDir), staleStagingAge); err != nil {
				log.Warn("could not sweep stale temporary upload files", "snapshotId", journal.snapshotID, "error", err.Error())
			} else if n > 0 {
				log.Info("removed stale temporary upload files", "snapshotId", journal.snapshotID, "count", n)
			}
		}
	}
	if journal != nil {
		// Best effort, like every journal write.
		_ = journal.StartAttempt()
	}
	// Probing writes to the reservation. Journal adoption and the writer
	// fence must have settled before the first probe.
	var seed *SeedBlock
	if seedDir != nil {
		if trial && journal == nil {
			return declineTrial(errTrialUnavailable)
		}
		seed, err = m.prepareSeed(runCtx, job, seedDir)
		if err != nil {
			if runCtx.Err() != nil {
				return stopBackupRun()
			}
			return declineTrial(err)
		}
	}
	var dispatch *seedDispatch
	scanCtx := runCtx
	finishEmptySlice := func(reason string) (*BackupJob, error) {
		if seed.AutoSlice {
			if runCtx.Err() != nil {
				return stopBackupRun()
			}
			if reason == "hard_stop" && !dispatch.window.IsZero() && !dispatch.now().Before(dispatch.window) {
				appendWarning(job, "The backup window closed. No backup was made. Retry during the next backup window.")
			} else {
				appendWarning(job, "Breeze reached the limit for this run. No backup was made. Retry the backup.")
			}
		}
		dispatch.reason = reason
		job.Status, job.CompletedAt = jobStatusCompleted, dispatch.now().UTC()
		return job, nil
	}
	if seed != nil {
		var releaseDispatch func()
		dispatch, releaseDispatch = startSeedDispatch(runCtx, seed, m.config.Provider)
		defer releaseDispatch()
		if stream != nil && stream.seedNow != nil {
			dispatch.now = stream.seedNow
		}
		scanCtx = dispatch.work
		if !seed.AutoSlice {
			reporting.start(dispatch, unwrapProvider(m.config.Provider), seed)
		}
		defer func() {
			if job.SeedDecline != nil {
				return
			}
			job.seedStopReason = dispatch.reason
			job.SeedResult.StopReason = dispatch.reason
			if stream != nil && stream.seed != nil {
				job.SeedResult.finish(job, stream.seed)
			}
		}()
		if why := dispatch.minimum(); why != "" && (seed.AutoSlice || seed.SliceKind != "reconcile") {
			return finishEmptySlice(why)
		}
	}
	// VSS: create shadow copy on Windows for application-consistent backup
	var vssSession *vss.VSSSession
	var shadowSpace *shadowSpaceWatch
	var freezeLowerBound time.Time
	// vssFailed records that this run asked for VSS and did not get it, so
	// system-state collection does not ask the same VSS subsystem again for
	// its own system-volume snapshot (systemstate.CollectOptions).
	vssFailed := false
	if provider, useVSS := m.resolveVSSProvider(); useVSS {
		if err := runCtx.Err(); err != nil {
			return stopBackupRun()
		}
		// Write in-memory registry changes to the hive files first, so the
		// snapshot's hives (the system-state capture and the whole-machine
		// walk both read them from it) include recent writes (#7367). Best
		// effort: it logs and never stops the run.
		flushRegistryBeforeSnapshot()
		vssStart := time.Now()
		vssCtx, cancel := context.WithTimeout(runCtx, 10*time.Minute)
		// CreatedAt is sampled after the freeze and can overstate coverage.
		if dispatch != nil && seed.SliceKind == "reconcile" {
			freezeLowerBound = dispatch.now().UTC()
		}
		session, vssErr := provider.CreateShadowCopy(vssCtx, extractVolumes(m.config.Paths))
		cancel()
		if vssErr == nil && session == nil {
			// (nil, nil) is a contract violation, not a success: the success
			// branch below dereferences the session immediately. Now that the
			// provider is injectable (BackupConfig.VSSProvider) that branch is
			// reachable from an implementation this package does not own, so
			// convert it into the same visible no-VSS outcome as a creation
			// failure rather than panicking the whole agent run.
			vssErr = errors.New("vss provider returned no session and no error")
		}
		if vssErr != nil {
			vssFailed = true
			log.Warn("VSS shadow copy failed, proceeding without VSS",
				"elapsedMs", time.Since(vssStart).Milliseconds(),
				"error", vssErr.Error(),
			)
			// #3027: the worst VSS outcome used to be the quietest one. When the
			// session never starts there is no VSSMetadata to send, so without
			// this the run reaches the server indistinguishable from a clean
			// VSS-backed backup — every path read live, every locked file at
			// risk of being skipped, and nothing anywhere saying so. The
			// per-path warning further down only fires when a session DID
			// start, so it cannot cover this branch.
			appendWarning(job, vssCreationFailureWarning(vssErr))
		} else {
			vssSession = session
			job.VSSMetadata = buildVSSMetadata(session, time.Since(vssStart).Milliseconds())
			if len(session.Warnings) > 0 {
				log.Warn("VSS completed with warnings",
					"warningCount", len(session.Warnings),
					"warnings", strings.Join(session.Warnings, "; "),
				)
			}
			defer func() {
				if releaseErr := provider.ReleaseShadowCopy(session); releaseErr != nil {
					log.Warn("failed to release VSS shadow copy", "error", releaseErr.Error())
				}
			}()
			// Every kind of run reads from this session, and its progress ticks
			// go on until it is released. Reported before the result is delivered.
			shadowSpace = newShadowSpaceWatch(runCtx, provider, session)
			phases.onTick(shadowSpace.poke)
			shadowSpace.poke()
			defer func() { shadowSpace.report(job, runErr) }()
		}
	}

	// System state collection: gather OS config, hardware profile, etc.
	var systemStateErr error
	// The exact warning fragment recorded for a failed collection, so the
	// state-only failure branch below can withdraw it when the same error
	// becomes the job's fatal Error (#5415) — otherwise the server's
	// errorLog, which joins Error and Warning with exact-string dedup only,
	// prints the same reason twice in slightly different wrappings.
	var systemStateWarning string
	// systemStateStagingIdx is always noStagingIdx now: the staging dir is
	// published separately (see publishSystemState) rather than appended to
	// backupPaths, so there is never an entry in backupPaths for the VSS
	// rewrite below to protect. Kept as a named constant purely so
	// reportableLiveReads (D8/D12's VSS machinery) keeps its existing "no
	// staging dir" signature unchanged.
	var systemStateStagingDir string
	systemStateStagingIdx := noStagingIdx
	if m.config.SystemStateEnabled {
		if err := runCtx.Err(); err != nil {
			return stopBackupRun()
		}
		// The shadow copy (when this run has one) was taken above, so hand
		// its roots to the collector: on Windows the registry hive files are
		// then copied out of the shadow copy instead of `reg.exe save`, which
		// Microsoft Defender blocks for SAM/SECURITY as
		// Trojan:Win32/Commando.A!ml (#5397).
		// Without a session covering the system volume (a system_image run
		// with no paths never requests one) the Windows collector takes its
		// own short-lived snapshot of that volume — unless VSS just failed
		// here, in which case it goes straight to its reg.exe fallback.
		ssOpts := systemstate.CollectOptions{
			StagingDir:               scratch,
			AcquireBackupPrivilege:   acquireBackupReadPrivilege,
			SkipSystemVolumeSnapshot: vssFailed,
		}
		if vssSession != nil {
			ssOpts.ShadowPaths = vssSession.ShadowPaths
		}
		manifest, stagingDir, ssErr := collectSystemState(runCtx, ssOpts)
		if ssErr != nil {
			systemStateErr = ssErr
			log.Warn("system state collection failed, proceeding without", "error", ssErr.Error())
			// systemStateErr alone only fails the run when there is nothing
			// else to fall back on (the len(files)==0 branch below). A run that
			// ALSO has configured file paths keeps going and completes green,
			// so without this the operator is never told the system state is
			// absent — the same silent outcome as #3026, reached by a different
			// route. CollectSystemState only errors when a REQUIRED class
			// failed, i.e. the capture would not boot at restore time.
			systemStateWarning = systemStateNotCollectedPrefix + ": " + ssErr.Error()
			appendWarning(job, systemStateWarning)
		} else {
			manifest.CollectorVersion = m.config.AgentVersion
			job.SystemStateManifest = manifest
			// Collection succeeded on all *required* artifacts (missing a
			// required class returns an error above and fails the run). Any
			// remaining incomplete steps are best-effort classes (certs, iis,
			// ...) — surface them as a completion warning so a degraded capture
			// is visible without discarding an otherwise-usable backup.
			if len(manifest.IncompleteSteps) > 0 {
				// appendWarning, NOT a raw assignment: this used to be the
				// first and only writer of job.Warning, but it is now one of
				// several (the collection-failure note above, the live-read
				// note and the uncaptured-artifacts note below). A raw
				// assignment here silently discards whichever of those ran
				// first.
				//
				// The VSS note is the one that mattered most: the VSS block
				// above runs first, and a wedged VSS/writer subsystem is
				// exactly what tends to leave system state incomplete too, so
				// the two co-occur. Overwriting here destroyed that note on
				// the one run where both mattered — and when the session never
				// started there is no VSSMetadata, so job.Warning is the only
				// channel that outcome has.
				incomplete := fmt.Sprintf("system state collection incomplete: %v failed", manifest.IncompleteSteps)
				appendWarning(job, incomplete)
				log.Warn("system state collection incomplete", "warning", incomplete)
			}
			// The staging dir is published to snapshots/<id>/system-state/ as
			// its own step (see publishSystemState in snapshot.go), never
			// appended to backupPaths — Option A of the D15 bare-metal-recovery
			// contract (see docs/superpowers/plans/backup/
			// 2026-09-09-bmr-system-state-contract.md). Record it so the
			// publish step(s) below can find it, and clean it up once this run
			// is done with it either way.
			systemStateStagingDir = stagingDir
			defer func() {
				if removeErr := os.RemoveAll(stagingDir); removeErr != nil {
					log.Warn("failed to clean up system state staging dir", "dir", stagingDir, "error", removeErr.Error())
				}
			}()
		}

		// Disk layout — independent of system-state success: a partial state
		// capture with a good layout is still worth knowing about, and vice
		// versa. Never fatal: the run is still a valid file backup.
		//
		// ErrUnsupportedPlatform (no collector for this GOOS, e.g. darwin) is
		// an EXPECTED, permanent condition, not a collection failure — it
		// never becomes a run warning, and job.BareMetal stays nil exactly
		// like a file-only run, so a healthy system-state run on an
		// unsupported platform stays warning-free.
		if lm, lerr := collectLayout(runCtx); lerr != nil {
			if errors.Is(lerr, layout.ErrUnsupportedPlatform) {
				log.Debug("disk layout capture skipped: unsupported platform")
			} else {
				log.Warn("disk layout capture failed", "error", lerr.Error())
				appendWarning(job, "disk layout was not captured: "+lerr.Error())
				job.BareMetal = &layout.Restorability{Restorable: false, Reasons: []string{"disk layout was not captured: " + lerr.Error()}}
			}
		} else {
			job.LayoutManifest = lm
			verdict := layout.Assess(lm)
			job.BareMetal = &verdict
			if !verdict.Restorable {
				appendWarning(job, "not bare-metal restorable: "+strings.Join(verdict.Reasons, "; "))
			}
		}
	}

	// sourceLiveness watches the shadow-copy roots this run reads from so the
	// upload loop can tell "the snapshot died" apart from "these files are
	// bad" (#3260).
	//
	// Built at the very top of the VSS block — before the path rewrite, and well
	// before the file walk, which on a large volume runs for minutes. That
	// ordering is load-bearing: newShadowRootLiveness calibrates by stat-ing
	// each root once and watching only the ones that answer, so it has to run
	// while the snapshot is as fresh as it will ever be. Calibrating after the
	// walk would risk arming the guard against a snapshot that had already
	// started to go.
	//
	// Stays nil for a non-VSS run: reading the live filesystem has nothing to
	// defend.
	var sourceLiveness sourceLivenessFn

	// Rewrite paths to shadow copy device paths when VSS is active
	if vssSession != nil {
		sourceLiveness = shadowSpace.explain(newShadowRootLiveness(vssSession.ShadowPaths))
		var unmappedIdx []int
		backupPaths, unmappedIdx = walkRoots(m.config.Paths, vssSession.ShadowPaths)

		journalDirsForExclude = withJournalShadows(journalDirsForExclude, vssSession.ShadowPaths)
		if liveReads := reportableLiveReads(backupPaths, unmappedIdx, systemStateStagingIdx); len(liveReads) > 0 {
			shadowedVolumes := make([]string, 0, len(vssSession.ShadowPaths))
			for vol := range vssSession.ShadowPaths {
				shadowedVolumes = append(shadowedVolumes, vol)
			}
			sort.Strings(shadowedVolumes)
			summary := summarizeLiveReads(liveReads)
			// Overlaps the provider's own UnprotectedVolumes warning for a
			// volume whose snapshot failed — every non-staging path's volume
			// was requested, so that is the common cause. What it adds is
			// path-level detail, and it uniquely covers the case the provider
			// cannot see: VSS reported total success but the path never
			// matched a shadow root.
			log.Warn("VSS is active but some backup paths are NOT routed through the shadow copy; "+
				"they will be read from the live volume, where in-use files can fail or be captured torn",
				"jobId", job.ID,
				"unmappedPathCount", len(liveReads),
				"paths", summary,
				"shadowedVolumes", strings.Join(shadowedVolumes, ", "),
			)
			// The log line alone is endpoint-local. Both server-visible channels
			// are used, deliberately, because they carry different things:
			// job.VSSMetadata (#3027) is the structured record — per-writer
			// state, unprotected volumes, shadow paths — persisted to
			// backup_jobs.vss_metadata for the device tab's VSS panel, while
			// this warning is the loud, always-rendered summary that survives
			// even when the IPC bounding drops vssMetadata as a bulk field
			// (result_bounds.go). The warning also uniquely covers the case
			// the VSS provider cannot see: VSS reported total success but the
			// path never matched a shadow root, so UnprotectedVolumes is empty.
			appendWarning(job, "read from the live volume, not the VSS shadow copy: "+summary)
		}
	}

	if err := runCtx.Err(); err != nil {
		return stopBackupRun()
	}
	if seed != nil {
		if stream == nil || journal == nil {
			return failRun(errors.New("seed requires streaming workspace and journal"))
		}

		if seed.SliceKind != "reconcile" {
			phases.start("inventorying")
		}
		stream.seed = newSeedCheckpoint(stream.workspace.Dir, stream.budget, m.config.Paths, excludes)
		if stream.base != nil {
			stream.seed.names = stream.base.names
		}
		if seed.AutoSlice && stream.base != nil {
			stream.seed.changedRoots = stream.base.metadata.BackupIdentity != m.runBackupIdentity()
		}
		if !seed.AutoSlice && stream.base != nil && stream.seed.exclude != nil {
			stream.base.excluded = stream.seed.excluded
		}
		stream.seed.state = seedDir.config
		stream.seed.dispatch = dispatch
		stream.seed.replay = journal.replay
		defer func() {
			if closeState := stream.seed.closeCrashes; closeState != nil {
				runErr = errors.Join(runErr, closeState())
			}
		}()
		stream.seed.coverage.SeriesID = seed.SeriesID
		stream.seed.coverage.Ordinal = seed.Ordinal
		var shadows map[string]string
		if vssSession != nil {
			shadows = vssSession.ShadowPaths
		}
		for i, root := range backupPaths {
			if _, mapped := mappedPathForVSS(root, shadows); !mapped {
				stream.seed.coverage.RootViews[fmt.Sprintf("path_%d", i)] = "live"
			}
		}
		if seed.SliceKind == "reconcile" {
			cutoff := dispatch.now().UTC()
			if vssSession != nil {
				cutoff = freezeLowerBound
			}
			stream.seed.coverage.CutoffAt = &cutoff
			if err := stream.seed.startReconcile(stream.workspace.Dir, stream.budget, seed.LayoutFingerprint); err != nil {
				return declineTrial(err)
			}
			defer dispatch.watch()()
		} else if err := m.inventorySeed(dispatch.work, seedDir, seed, excludes, shadows, progressFn, stream, sourceLiveness); err != nil {
			if errors.Is(err, errSourceSnapshotGone) {
				return failRun(sourceGoneError(err, journal.snapshotID, 0, 0, 0, true))
			}
			if runCtx.Err() == nil && dispatch.work.Err() != nil && (errors.Is(err, context.Canceled) || errors.Is(err, errBackupStopped)) {
				return finishEmptySlice(dispatch.interrupted())
			}
			if runCtx.Err() != nil {
				return stopBackupRun()
			}
			return failRun(err)
		}
	}
	if stream != nil {
		stream.workspace.seedCoverage = false
		stream.workspace.autoSlice = stream.seed.autoSlice()
		stream.workspace.seedMerge = stream.seed != nil && !stream.workspace.autoSlice
	}
	// The tree walk may spend a long time between entries and can run for many minutes on a
	// large volume, so without a bounding pair of log lines it is
	// indistinguishable from a hang. Same reasoning as the per-file upload
	// timing in snapshot.go (#2790).
	phases.start("scanning")
	log.Info("scanning backup paths", "jobId", job.ID, "pathCount", len(backupPaths))
	scanStart := time.Now()
	capturePermissions := m.config.CaptureSecurityDescriptors && (runtime.GOOS == "windows" || m.readSecurity != nil)
	var permissions permissionReport
	var files []backupFile
	var reparseSkipped *reparseSkips
	var scanErr error
	var fileCount int
	if stream == nil {
		files, reparseSkipped, scanErr = m.collectWithPermissions(runCtx, backupPaths, newExcludeMatcher(excludes), journalDirsForExclude, &permissions, phases.countFiles("scanning"))
		fileCount = len(files)
	} else {
		stream.walk = newWalkSink(stream.workspace.Dir, stream.budget)
		stream.walk.options.read = stream.readDir
		stream.walk.scanned = phases.countFiles("scanning")
		if vssSession != nil {
			stream.shadows = vssSession.ShadowPaths
		}
		if stream.source != nil {
			reparseSkipped, scanErr = newReparseSkips(), stream.source(stream.walk)
		} else {
			reparseSkipped, scanErr = m.walkWithPermissions(scanCtx, backupPaths, newExcludeMatcher(excludes), journalDirsForExclude, stream.walk, &permissions, stream)
		}
		if stream.seed != nil && stream.seed.reconcile != nil && runCtx.Err() == nil {
			if scanCtx.Err() != nil && (scanErr == nil || errors.Is(scanErr, errBackupStopped)) {
				dispatch.reason = dispatch.interrupted()
				if seed.AutoSlice {
					return finishEmptySlice(dispatch.reason)
				}
				stream.seed.stop = errSliceEnd
				scanErr = nil
			} else if scanErr == nil {
				stream.seed.coverage.InventoryComplete = true
			}
			scanCtx = dispatch.publish
		}
		if dispatch != nil && runCtx.Err() == nil && scanCtx.Err() != nil && (scanErr == nil || errors.Is(scanErr, errBackupStopped)) {
			return finishEmptySlice(dispatch.interrupted())
		}
		if scanErr != nil && !errors.Is(scanErr, errBackupStopped) {
			return failRun(scanErr)
		}
		if scanErr == nil {
			scanErr = errors.Join(stream.scanDetails...)
			if err := stream.walk.finish(); err != nil {
				return failRun(err)
			}
			// An automatic checkpoint keeps unvisited entries exactly as
			// they were. Visited entries already carry the current descriptor.
			if c := stream.seed; capturePermissions && c != nil && !c.autoSlice() && stream.base != nil {
				c.permissionRows = c.spool.New(c.sortBudget, walkLess)
				c.permissions = stream.walk.permissions
				defer func() { _ = c.permissionRows.Close() }()
			}
			var reconcileFiles int64
			manifestSize := stream.result.limits.projection(m.config.Provider, journal, stream.seed)
			if err := stream.walk.drain(func(f backupFile) error {
				if scanCtx.Err() != nil {
					return errBackupStopped
				}
				if c := stream.seed; c != nil && c.reconcile != nil {
					// A JSON checkpoint cannot round-trip arbitrary bytes. Use
					// the ordinary pass before admitting even the first upload.
					if c.autoSlice() && (!utf8.ValidString(f.sourcePath) || !utf8.ValidString(f.originalPath) || !utf8.ValidString(f.snapshotPath) || !utf8.ValidString(f.linkTarget)) {
						return errTrialUnavailable
					}
					if f.kind != KindDir {
						reconcileFiles++
					}
					if err := c.reconcile.mark(journalLookupKey(f), walkedPath); err != nil {
						return err
					}
				}
				if c := stream.seed; c != nil && c.permissionRows != nil && (f.kind == "" || f.kind == KindDir) {
					if err := c.recordPermissions(f); err != nil {
						return err
					}
				}
				if err := manifestSize.add(f); err != nil {
					return err
				}
				stream.result.total++
				stream.result.scanned += f.size
				return nil
			}); err != nil {
				if dispatch != nil && runCtx.Err() == nil && errors.Is(err, errBackupStopped) {
					return finishEmptySlice(dispatch.interrupted())
				}
				if errors.Is(err, errBackupStopped) {
					return stopBackupRun()
				}
				return failRun(err)
			}
			if err := manifestSize.check(); err != nil {
				if scanErr != nil {
					log.Warn("backup file scan completed with errors", "count", stream.scanCount, "error", scanErr.Error())
				}
				return failRun(joinManifestError(scanErr, err))
			}
			fileCount = stream.result.total
			if c := stream.seed; c != nil && c.reconcile != nil {
				c.inventoried, c.inventoryBytes = reconcileFiles, stream.result.scanned
				c.reconcile.entries = fileCount
				c.reconcile.scanErrors = stream.scanCount
				if !seed.AutoSlice && progressFn != nil {
					progressFn(RunProgress{SeedPhase: "inventorying", SeedFilesInventoried: c.inventoried, SeedEntriesInventoried: int64(c.reconcile.entries), SeedBytesInventoried: c.inventoryBytes, SeedInventoryComplete: c.coverage.InventoryComplete})
				}
			}
		}
	}
	if scanErr != nil {
		if errors.Is(scanErr, errBackupStopped) {
			return stopBackupRun()
		}
		if stream == nil {
			log.Warn("backup file scan completed with errors", "error", scanErr.Error())
		} else {
			log.Warn("backup file scan completed with errors", "count", stream.scanCount, "error", scanErr.Error())
			if stream.scanCount > len(stream.scanDetails) {
				scanErr = streamScanError{stream.scanDetails, stream.scanCount}
			}
		}
	}
	if scanErr != nil || permissions.reads.count > 0 || permissions.folders > 0 || reparseSkipped.total > 0 {
		// Of a volume whose shadow copy went away during the scan only a part
		// is known. If that part is unchanged nothing is uploaded, so no upload
		// would notice, and the rest would be missing without a word.
		if gone := sourceLiveness.anyGone(backupPaths); gone != nil {
			snapshotID := ""
			if journal != nil {
				snapshotID = journal.snapshotID
			}
			return failRun(sourceGoneError(gone, snapshotID, 0, 0, fileCount, journal != nil))
		}
	}
	// Junctions and mount points the walk skipped (#7051). Reported right
	// after a completed scan, so the Warning is on the job however the rest
	// of the run ends. A run stopped mid-scan (above) produces no snapshot
	// and reports none.
	if vssSession != nil {
		for i := range reparseSkipped.sample {
			reparseSkipped.sample[i].path = livePathForVSS(reparseSkipped.sample[i].path, vssSession.ShadowPaths)
		}
		for i := range reparseSkipped.notLocalSample {
			reparseSkipped.notLocalSample[i].path = livePathForVSS(reparseSkipped.notLocalSample[i].path, vssSession.ShadowPaths)
		}
		// Junctions captured as links (#7325) restore under the live path
		// they mirror, exactly like files (originalPathsForVSS below).
		for i := range reparseSkipped.junctions {
			if live := livePathForVSS(reparseSkipped.junctions[i].SourcePath, vssSession.ShadowPaths); live != reparseSkipped.junctions[i].SourcePath {
				reparseSkipped.junctions[i].OriginalPath = live
			}
		}
	}
	// Before the longer notes, which can be cut at the end.
	liveRoots, _ := walkRoots(m.config.Paths, nil)
	reportLinkedRoots(runCtx, job, reparseSkipped.linkedRoots, liveRoots, excludes)
	reportSkippedReparsePoints(job, reparseSkipped)
	if n := len(reparseSkipped.junctions); n > 0 {
		log.Info("backup scan captured junctions as links", "jobId", job.ID, "junctions", n)
	}
	if n := reparseSkipped.systemFiles; n > 0 {
		log.Info("backup scan left out Windows shadow copy storage and memory files", "jobId", job.ID, "files", n)
	}
	log.Info("scan complete",
		"jobId", job.ID,
		"files", fileCount,
		"elapsedMs", time.Since(scanStart).Milliseconds(),
	)
	if stream == nil && vssSession != nil {
		// Recover the pre-VSS-rewrite path for each file so the checkpoint
		// journal has a stable resume key — see originalPathsForVSS and the
		// backupFile.originalPath doc comment.
		originalPathsForVSS(files, vssSession.ShadowPaths)
	}
	if stream == nil {
		if err := m.limits.projection(m.config.Provider, journal, nil).measure(files); err != nil {
			return failRun(joinManifestError(scanErr, err))
		}
	}
	// NOTE: system-state artifacts are no longer part of `files` at all (see
	// the SystemStateEnabled block above) — they are uploaded by
	// publishSystemState from job.SystemStateManifest/systemStateStagingDir
	// directly, below and after createSnapshotWithProgress. That function
	// reads each artifact straight from disk and fails loudly if one is
	// missing or unreadable, which is a strictly stronger guarantee than the
	// old "did the file walk happen to see it" proxy check this replaced —
	// see the plan doc's Wave 1 section for why the old check (markSystem-
	// StateFiles/systemStateArtifactsMissing) is now dead code and was
	// removed rather than left inert.
	// Gate manifest publication whenever server-owned mode is on (D18
	// §3.1) — keyed on BaseSnapshotID being present, NOT on the lease
	// being non-zero (P1 fix): Task 1's payload validation guarantees a
	// non-zero lease whenever BaseSnapshotID is set, but the gate's
	// INSTALLATION must not itself depend on that value, or a payload that
	// somehow slipped validation with a zero lease would run completely
	// ungated instead of hitting checkPublish's fail-closed zero-lease
	// branch. Legacy servers (nil BaseSnapshotID) get the unwrapped
	// provider and fully unchanged behavior. Applies to full runs too, not
	// just incremental ones — the server fences every dispatched run's
	// late-result window this way.
	//
	// Built BEFORE the len(files)==0 branch below (moved here on the D15
	// merge) because that branch's state-only-zero-files publish path
	// (publishSystemState + publishSnapshotManifest, D15 Wave 1) also
	// writes snapshots/<id>/system-state/manifest.json and
	// snapshots/<id>/manifest.json directly — isManifestPath matches both
	// by basename, so leaseGate fences that path exactly like the ordinary
	// createSnapshotWithProgress call below. Using the raw m.config.Provider
	// there instead would let a state-only run publish past its lease with
	// no fence at all.
	uploadProvider := m.config.Provider
	if m.config.BaseSnapshotID != nil {
		uploadProvider = &leaseGate{
			BackupProvider:        m.config.Provider,
			publishLeaseExpiresAt: m.config.PublishLeaseExpiresAt,
			journal:               journal,
		}
	}

	if fileCount == 0 && seed != nil && seed.AutoSlice {
		job.SeedDecline = &SeedDecline{SeedDeclinedReason: SeedDeclineOrdinaryRun}
		seed = nil
	}
	if fileCount == 0 && (seed == nil || stream.base == nil) {
		if seed != nil {
			return failRun(errors.New("empty seed selection"))
		}
		if err := runCtx.Err(); err != nil {
			return stopBackupRun()
		}
		stateHasArtifacts := systemStateStagingDir != "" && job.SystemStateManifest != nil && len(job.SystemStateManifest.Artifacts) > 0
		if !stateHasArtifacts && m.config.SystemStateEnabled && len(m.config.Paths) == 0 {
			// A system-state-only run (no configured file paths) that
			// collected nothing: success depends entirely on what was
			// collected above, since there is no ordinary-files fallback.
			// Nothing to publish (collection failed, or produced a manifest
			// with zero artifacts) is a hard failure — a green empty
			// snapshot would silently protect nothing.
			var runErr error
			if systemStateErr != nil {
				// The collection failure is the terminal error here, so the
				// warning raised for it upstream is a duplicate: the server
				// concatenates error and warning into
				// backup_jobs.error_log and dedupes exact string matches
				// only, so "<reason>; system state was not collected:
				// <reason>" survived as two copies of the same sentence
				// (#5415). Withdraw the note and carry its framing on the
				// error instead — dropping the warning outright would have
				// left the operator with a bare "reg save failed for
				// hive(s) [SYSTEM]: …" and no statement of what that cost
				// the backup. Wrapped with %w so callers matching on the
				// collector's error still do.
				runErr = fmt.Errorf("%s: %w", systemStateNotCollectedPrefix, systemStateErr)
				removeWarning(job, systemStateWarning)
			} else {
				runErr = errors.New("system state collection produced no artifacts")
			}
			job.Status = jobStatusFailed
			job.CompletedAt = time.Now().UTC()
			job.Error = errors.Join(scanErr, runErr)
			return job, job.Error
		}
		if stateHasArtifacts {
			// State was collected with at least one artifact — publish it
			// even though the ordinary file walk yielded nothing.
			// Deliberately NOT gated on len(m.config.Paths)==0: a MIXED run
			// (SystemStateEnabled with configured file paths too) can walk
			// zero files just as easily — an empty directory, everything
			// excluded, or a stale configured path — and losing the
			// already-collected state in that case is exactly as silent a
			// failure as the pure state-only case this branch was written
			// for. Publish it as its own snapshot: system-state/ artifacts +
			// manifest, plus the ordinary (empty-files) manifest.json so the
			// snapshot-id group stays "manifest-bearing" for GC (see
			// markLiveBackupObjects in apps/api/src/jobs/backupRetention.ts).
			// A publish failure here is a hard job failure, not `completed`
			// — there is no ordinary-files fallback for this snapshot.
			snapshot := &Snapshot{
				ID:        runSnapshotID(uploadProvider),
				Timestamp: time.Now().UTC(),
				// Files must be a non-nil empty slice, not the zero value: the
				// field has no `omitempty` (a genuine empty-files manifest
				// must still round-trip as "files":[]), and a nil slice
				// encodes as `"files":null`, which the API's resultSchemas/
				// queueSchemas reject (z.array(...).optional() accepts a
				// missing key or [] but not null) — that silently drops the
				// whole job result server-side.
				Files:          []SnapshotFile{},
				BackupIdentity: m.runBackupIdentity(),
				// Junctions the walk captured (#7325) belong on this
				// manifest too: a path holding nothing but junctions walks
				// zero files.
				Junctions: reparseSkipped.junctions,
			}
			// The brokered writer uses the journal's ID for state-only
			// runs too. A direct writer minted a separate ID above.
			var stateJournal *snapshotJournal
			if journal != nil && journal.snapshotID == snapshot.ID {
				stateJournal = journal
				_ = stateJournal.RecordBaseDecision("")
			}
			rec := newControlRecorder(stateJournal)
			snapshot.PublishedObjects = rec.objects
			if _, pubErr := publishSystemState(runCtx, uploadProvider, scratch, rec, snapshot.ID, systemStateStagingDir, job.SystemStateManifest); pubErr != nil {
				job.Status = jobStatusFailed
				job.CompletedAt = time.Now().UTC()
				job.Error = fmt.Errorf("system state publish failed: %w", pubErr)
				return job, job.Error
			}
			if job.LayoutManifest != nil {
				if _, pubErr := publishLayoutManifest(runCtx, uploadProvider, scratch, rec, snapshot.ID, job.LayoutManifest); pubErr != nil {
					job.Status = jobStatusFailed
					job.CompletedAt = time.Now().UTC()
					job.Error = fmt.Errorf("layout manifest publish failed: %w", pubErr)
					return job, job.Error
				}
			}
			if _, pubErr := publishSnapshotManifest(runCtx, uploadProvider, scratch, rec, snapshot); pubErr != nil {
				job.Status = jobStatusFailed
				job.CompletedAt = time.Now().UTC()
				job.Error = fmt.Errorf("system state publish failed: %w", pubErr)
				return job, job.Error
			}
			if stateJournal != nil {
				if err := stateJournal.Complete(); err != nil {
					log.Warn("Breeze saved the backup but could not remove the checkpoint. Check the checkpoint folder permissions.", "error", err)
				}
				journalOwned = true
			}
			job.Snapshot = snapshot
			job.markManifestFormat()
			job.BytesBackedUp = 0
			job.CompletedAt = time.Now().UTC()
			job.Status = jobStatusCompleted
			// A fresh snapshot id with no file entries: always a full run.
			m.attestPublishedSnapshot(job, snapshot, nil)
			log.Info("backup run finished with state artifacts but zero walked files",
				"status", job.Status,
				"jobId", job.ID,
				"snapshotId", snapshot.ID,
				"artifacts", len(job.SystemStateManifest.Artifacts),
				"configuredPaths", len(m.config.Paths),
				"elapsedMs", time.Since(job.StartedAt).Milliseconds(),
			)
			return job, nil
		}
		job.Status = jobStatusSkipped
		job.CompletedAt = time.Now().UTC()
		job.Error = scanErr
		return job, scanErr
	}

	// This run's backup identity (device + destination + run kind — see
	// runBackupIdentity/Snapshot.BackupIdentity) is computed once and reused
	// both to select this run's dedupe base below and to stamp the new
	// snapshot's own manifest, so a LATER run can find this one without
	// picking up another device's or run-kind's snapshot instead (D6).
	runIdentity := m.runBackupIdentity()

	// Previous-manifest fetch for incremental reference decisions (manifest
	// v2). Fail-open: any fetch/parse problem collapses to a loud log line
	// and a full run — dedupe is strictly an optimization and must never
	// fail or block a backup (see previousManifest's doc comment).
	//
	// A system-state-only run (SystemStateEnabled with no configured file
	// paths) never reaches this line at all — see the len(files)==0 branch
	// above, which returns before this point since system-state artifacts
	// are no longer part of `files` (they are published separately by
	// publishSystemState). So len(m.config.Paths) > 0 always holds by the
	// time we get here; this expression is kept as an explicit guard rather
	// than assumed, so a future change to the branches above fails safe
	// (skips dedupe) instead of silently building a reference index off an
	// unintended run shape.
	var prevSnapshot *Snapshot
	var retryNames *autoSelection
	incrementalDedupeActive := !m.config.SystemStateEnabled || len(m.config.Paths) > 0
	if incrementalDedupeActive {
		if m.config.BaseSnapshotID != nil {
			// Server-owned mode (D18 §3.1): the protocol switch is presence
			// of baseSnapshotId in the backup_run payload (see
			// exec_backup.go). The agent never lists the bucket to choose a
			// base in this mode.
			var prev *Snapshot
			var reason string
			if stream != nil {
				prev, reason = stream.previous()
			} else {
				if declined {
					retryNames = m.retrySelection(runCtx)
				}
				prev, reason = retryNames.fetchServerOwnedBase(runCtx, m.config.Provider, *m.config.BaseSnapshotID, runIdentity, m.config.BaseAttestation)
			}
			if prev == nil && isBaseAttestationFallback(reason) {
				// The run still completes, as a full one; say why.
				appendWarning(job, reason)
			}
			if prev == nil {
				log.Info("running full backup, no reference dedupe",
					"mode", "server-owned",
					"baseSnapshotId", *m.config.BaseSnapshotID,
					"reason", reason,
				)
			} else {
				prevSnapshot = prev
				log.Info("using server-selected base for incremental reference dedupe",
					"mode", "server-owned",
					"baseSnapshotId", prev.ID,
				)
			}
		} else {
			// Legacy mode: server predates the field, fall back to the
			// original bucket-listing lookup.
			var prev *Snapshot
			var reason string
			if stream != nil {
				prev, reason = stream.previous()
			} else {
				prev, reason = previousManifest(runCtx, m.config.Provider, runIdentity)
			}
			if prev == nil {
				log.Info("running full backup, no reference dedupe", "mode", "legacy", "reason", reason)
			} else {
				prevSnapshot = prev
			}
		}
	}

	// Checkpoint the base this run actually uses before anything that
	// references it is published (a resumed run's attestation needs it).
	var parentSnapshotID *string
	if prevSnapshot != nil {
		id := prevSnapshot.ID
		parentSnapshotID = &id
	}
	if journal != nil {
		parent := ""
		if parentSnapshotID != nil {
			parent = *parentSnapshotID
		}
		_ = journal.RecordBaseDecision(parent)
	}

	// Hand off from the whole-run keepalive to the upload loop's own
	// live-counter keepalive: stop it here so the two never emit concurrently
	// (the upload-phase keepalive reports real filesDone/bytesDone, which the
	// whole-run one cannot see). The remaining pre-upload work (journal open,
	// stale-prefix cleanup) is fast local/one-shot I/O, not a reaper concern.
	stopRunKeepalive()

	phases.reconcile = seed != nil && !seed.AutoSlice && seed.SliceKind == "reconcile"
	if journal != nil && journal.resumed {
		phases.start("recovering")
	} else {
		phases.start("uploading")
	}
	if progressFn != nil {
		var bytesTotal int64
		for _, f := range files {
			bytesTotal += f.size
		}
		// Initial "scanning done" notice: totals are now known even though
		// nothing has uploaded yet, so the server learns the run's scope
		// before the (throttled) per-file progress calls start arriving.
		// No snapshot exists yet — createSnapshotWithProgress mints the ID
		// below and emits it on its own first (forced) progress call.
		if stream != nil {
			bytesTotal = stream.result.scanned
		}
		progressFn(RunProgress{FilesTotal: fileCount, BytesTotal: bytesTotal})
	}

	// D18 W03 hoisted the journal-open (and its stale-journal handling) to
	// before VSS/scan, and removed the agent-side stale-journal remote
	// cleanup entirely (D18 §3.5) — see that block earlier in this
	// function. D15's snapshotOpts/withSystemState wiring is independent of
	// that and slots in here unchanged.
	snapshotOpts := []createSnapshotOption{
		func(o *createSnapshotOptions) {
			o.phases = &phases
			o.uploadedBytes = job.UploadedBytes
			o.names = retryNames
			o.limits = m.limits
		},
		withRunIdentity(runIdentity), withUploadStagingDir(scratch), withJunctions(reparseSkipped.junctions),
		// Mid-pass warnings (the window forecast, #11014) land on the job as
		// they happen, so a run that later fails still reports them.
		withRunWarning(func(w string) { appendWarning(job, w) }),
	}
	if m.config.SystemStateEnabled && systemStateStagingDir != "" && job.SystemStateManifest != nil && len(job.SystemStateManifest.Artifacts) > 0 {
		// Publish system state under this call's own snapshot ID, BEFORE its
		// ordinary manifest.json — see withSystemState's doc comment. This
		// replaces a separate publishSystemState call this function used to
		// make AFTER createSnapshotWithProgress returned, which published the
		// ordinary manifest first (wrong order — D15 Wave 1 finding #4).
		snapshotOpts = append(snapshotOpts, withSystemState(systemStateStagingDir, job.SystemStateManifest))
	}
	if m.config.SystemStateEnabled && job.LayoutManifest != nil {
		snapshotOpts = append(snapshotOpts, withLayout(job.LayoutManifest))
	}
	// Ownership of the journal's fd lifecycle transfers to
	// createSnapshotWithProgress from here on (it has its own
	// completed/Abandon defer) — this function's defer above must not also
	// Abandon() it out from under that call.
	journalOwned = true
	var snapshot *Snapshot
	var snapErr error
	if stream == nil {
		snapshot, snapErr = createSnapshotWithProgress(runCtx, uploadProvider, files, progressFn, journal, prevSnapshot, sourceLiveness, snapshotOpts...)
	} else {
		pass := streamPass{seed: stream.seed, provider: uploadProvider, journal: journal, budget: stream.budget}
		pass.resumePlain = stream.autoSliceEnabled()
		// A direct caller can inspect an unspilled snapshot. Preserve the
		// original path bytes here: JSON round-tripping replaces invalid UTF-8.
		var directFiles []SnapshotFile
		if (stream.seed == nil || stream.seed.autoSlice()) && stream.consume == nil && !stream.spilled {
			stream.result.observe = func(f SnapshotFile) {
				if !stream.spilled {
					directFiles = append(directFiles, f)
				}
			}
		}
		if capturePermissions {
			observe := stream.result.observe
			stream.result.observe = func(f SnapshotFile) {
				permissions.countMissing(f)
				if observe != nil {
					observe(f)
				}
			}
		}
		snapshot, snapErr = createStreamingSnapshot(runCtx, stream.workspace, pass, stream.walk, stream.base, progressFn, sourceLiveness, &stream.result, snapshotOpts...)
		if snapshot != nil && !stream.spilled && !stream.result.index.spilled {
			snapshot.Files = directFiles
		}
	}
	if dispatch != nil && snapErr == nil && snapshot == nil && runCtx.Err() == nil {
		if stream.seed.reconcile != nil && stream.seed.coverage.InventoryComplete && stream.seed.stop == nil && !stream.seed.reconcile.pending && fileCount == 0 {
			job.Status, job.CompletedAt = jobStatusSkipped, dispatch.now().UTC()
			job.Error = scanErr
			return job, scanErr
		}
		return finishEmptySlice(dispatch.reason)
	}
	if errors.Is(snapErr, errBackupStopped) {
		return stopBackupRun()
	}
	job.CompletedAt = time.Now().UTC()
	job.Snapshot = snapshot
	job.markManifestFormat()
	if snapshot != nil {
		if capturePermissions && stream == nil {
			for _, f := range snapshot.Files {
				permissions.countMissing(f)
			}
		}
		if stream != nil && stream.seed != nil {
			permissions.earlier = stream.seed.missingPriorSD
			permissions.kept = stream.seed.keptSD
			permissions.rejected += stream.seed.mergeOverflow
		}
		if warning := permissions.warning(); warning != "" {
			appendWarning(job, warning)
			log.Warn(warning)
		}
		job.BytesBackedUp = snapshot.Size
		if stream != nil {
			job.FilesBackedUp = stream.result.index.Len()
			job.ReferencedFiles, job.ReferencedBytes = stream.result.references, stream.result.referencedBytes
		} else {
			job.FilesBackedUp = len(snapshot.Files)
			// Derived purely from the finished manifest (no isRef flag — see
			// isReferenceEntry) rather than a counter threaded out of
			// createSnapshotWithProgress: Snapshot itself must stay clean of any
			// reference-count fields (they're result/wire-only, not manifest
			// content — see BackupJob.ReferencedFiles's doc comment).
			for _, f := range snapshot.Files {
				// See the identical guard/comment above: a content-less entry
				// is never a reference (review finding, PR #5520).
				if f.HasContent() && isReferenceEntry(f, snapshot.ID) {
					job.ReferencedFiles++
					job.ReferencedBytes += f.Size
				}
			}
		}
	}
	if err := runCtx.Err(); err != nil {
		return stopBackupRun()
	}

	if snapErr != nil {
		if errors.Is(snapErr, errBackupStopped) {
			return stopBackupRun()
		}
		combinedErr := joinManifestError(scanErr, snapErr)
		job.Status = jobStatusFailed
		job.Error = combinedErr
		return job, combinedErr
	}

	m.attestPublishedSnapshot(job, snapshot, parentSnapshotID)

	// A run with BOTH configured file paths and system state (SystemStateEnabled
	// with len(m.config.Paths) > 0 — the state-only case above already handled
	// SystemStateEnabled with no configured paths) already published its
	// collected system state INSIDE createSnapshotWithProgress above, via the
	// withSystemState option — before its ordinary manifest, per D15 Wave 1
	// finding #4. A publish failure there surfaces as snapErr (checked
	// above), which fails the job loudly: a system_image-shaped run that
	// reports `completed` while its state silently never reached the
	// snapshot is exactly the bug this fixes, so a partial success (files
	// ok, state missing) must not read as `completed`.

	// Per-file upload failures on a PARTIAL success (some files uploaded,
	// some skipped/stalled/retry-exhausted): the job still completes — the
	// snapshot is real and restorable for what it contains — but the
	// failures must be visible server-side rather than silently swallowed
	// (a green job that is an incomplete restore point). Fold them into
	// Warning (which the server persists to the job's errorLog) and
	// ErrorCount, appending after any earlier system-state warning.
	if snapshot != nil && len(snapshot.UploadFailures) > 0 {
		job.ErrorCount = len(snapshot.UploadFailures)
		if stream != nil {
			job.ErrorCount = stream.result.failures
		}
		failureWarning := uploadFailureSummary(snapshot.UploadFailures, fileCount, job.ErrorCount)
		appendWarning(job, failureWarning)
		log.Warn("snapshot completed with upload failures", "warning", failureWarning, "errorCount", job.ErrorCount)
	}

	// Volatile files (#5581): kept changing while being backed up, so their
	// manifest entry describes the last pre-upload measurement rather than
	// any single instant an observer could point to. Not an error (the
	// files ARE backed up, and restore/verify treat a mismatch on them as
	// advisory) — surfaced as a Warning only, no ErrorCount contribution.
	if snapshot != nil && snapshot.VolatileFiles > 0 {
		volatileWarning := fmt.Sprintf("%d file(s) were modified while being backed up (recorded as volatile)", snapshot.VolatileFiles)
		appendWarning(job, volatileWarning)
		log.Warn("snapshot completed with volatile files", "warning", volatileWarning, "volatileFiles", snapshot.VolatileFiles)
	}

	// Collection-phase (scan) errors — permission-denied files, walk failures,
	// unreadable stat — are folded into the SAME ErrorCount/Warning summary as
	// upload failures so they're visible on the wire. scanErr is an errors.Join
	// of per-file errors; without this a run that silently skipped hundreds of
	// unreadable files would complete as a GREEN job with errorCount 0, because
	// BackupJob.Error marshals to `{}` and the server never reads it (see the
	// Error field's doc comment). Success path only: on a hard failure scanErr
	// already rides job.Error alongside the fatal error above.
	scanFailures := flattenJoinedErrors(scanErr)
	scanCount := len(scanFailures)
	scanned := totalScannedBytes(files)
	if stream != nil {
		scanCount = stream.scanCount
		scanned = stream.result.scanned
	}
	if scanCount > 0 {
		job.ErrorCount += scanCount
		scanWarning := scanErrorSummary(scanFailures, scanCount)
		appendWarning(job, scanWarning)
		log.Warn("snapshot completed with scan failures", "warning", scanWarning)
	}

	// Proportionality gate (#3000). The failures above are already visible via
	// Warning/ErrorCount, but until now a run that stored essentially nothing
	// carried the same terminal status as a clean one. classifyCompletionStatus
	// downgrades only a DISPROPORTIONATE loss to `partial`; a handful of
	// failures in a large run still completes, preserving the deliberate
	// partial-success design above.
	protected := job.BytesBackedUp
	var kept []string
	if stream != nil && stream.seed != nil && stream.seed.reconcile != nil && snapshot.CoverageKind != "" {
		protected = stream.seed.reconcile.protected
		if snapshot.CoverageKind == selectionComplete {
			kept = stream.seed.reconcile.keptWarnings()
		}
	}
	job.Status = classifyCompletionStatus(protected, scanned, job.ErrorCount, fileCount+scanCount)
	for _, warning := range kept {
		job.Status = jobStatusPartial
		// Other scan errors may have filled the bounded detail sample.
		appendWarningOnce(job, warning)
	}
	job.Error = scanErr
	if stream != nil && scanCount > 0 && len(stream.directErrors) == scanCount {
		job.Error = errors.Join(stream.directErrors...)
	}
	log.Info("backup run finished",
		"status", job.Status,
		"jobId", job.ID,
		"snapshotId", snapshotID(snapshot),
		"filesBackedUp", job.FilesBackedUp,
		"bytesBackedUp", job.BytesBackedUp,
		"headTimeouts", headTimeouts(uploadProvider),
		"referencedFiles", job.ReferencedFiles,
		"referencedBytes", job.ReferencedBytes,
		"errorCount", job.ErrorCount,
		"elapsedMs", time.Since(job.StartedAt).Milliseconds(),
	)
	return job, nil
}

// snapshotID returns s.ID, or "" for a nil snapshot, so completion logging
// never has to guard the nil case inline.
func snapshotID(s *Snapshot) string {
	if s == nil {
		return ""
	}
	return s.ID
}

// maxUploadFailureDetails caps how many individual per-file error messages
// summarizeUploadFailures includes in a job Warning — the full list can be
// thousands of entries, and the Warning lands in a DB text column and the UI.
const maxUploadFailureDetails = 5

// summarizeUploadFailures renders a partial-success run's per-file upload
// failures as a human-readable Warning fragment:
// "N of M files failed to upload: <first errors> (+K more)".
func summarizeUploadFailures(failures []error, filesTotal int) string {
	return uploadFailureSummary(failures, filesTotal, len(failures))
}
func uploadFailureSummary(failures []error, filesTotal, count int) string {
	if count == 0 {
		return ""
	}
	details := make([]string, 0, maxUploadFailureDetails)
	for i, err := range failures {
		if i >= maxUploadFailureDetails {
			break
		}
		details = append(details, err.Error())
	}
	summary := fmt.Sprintf("%d of %d files failed to upload: %s",
		count, filesTotal, strings.Join(details, "; "))
	if count > maxUploadFailureDetails {
		summary += fmt.Sprintf(" (+%d more)", count-maxUploadFailureDetails)
	}
	return summary
}

// summarizeScanErrors renders a run's collection-phase (scan) failures as a
// human-readable Warning fragment: "N file(s) could not be read during
// collection: <first errors> (+K more)". Detail count is capped the same way
// as summarizeUploadFailures (the full list can be thousands of entries and
// the Warning lands in a DB text column and the UI).
func summarizeScanErrors(failures []error) string {
	return scanErrorSummary(failures, len(failures))
}
func scanErrorSummary(failures []error, count int) string {
	if count == 0 {
		return ""
	}
	details := make([]string, 0, maxUploadFailureDetails)
	for i, err := range failures {
		if i >= maxUploadFailureDetails {
			break
		}
		details = append(details, err.Error())
	}
	summary := fmt.Sprintf("%d file(s) could not be read during collection: %s",
		count, strings.Join(details, "; "))
	if count > maxUploadFailureDetails {
		summary += fmt.Sprintf(" (+%d more)", count-maxUploadFailureDetails)
	}
	return summary
}

// flattenJoinedErrors unwraps an errors.Join tree (or a single wrapped error)
// into its individual leaf errors so per-file failures can be counted. Returns
// nil for a nil error. collectBackupFilesFromPaths returns its per-file errors
// as one errors.Join, and this recovers the individual count for ErrorCount.
func flattenJoinedErrors(err error) []error {
	if err == nil {
		return nil
	}
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		var out []error
		for _, e := range joined.Unwrap() {
			out = append(out, flattenJoinedErrors(e)...)
		}
		return out
	}
	return []error{err}
}

// appendWarning appends fragment to job.Warning, joining with "; " when the
// job already carries an earlier warning (e.g. a partial system-state note).
// buildVSSMetadata converts a live VSS session into the metadata block the
// server persists to backup_jobs.vss_metadata (#3027).
//
// Extracted from RunBackupContext's Windows-gated branch so it is directly
// callable from a portable test — the original inline struct literal copied
// five of the session's six diagnostic fields and silently dropped
// UnprotectedVolumes, and nothing could reach it to notice.
func buildVSSMetadata(session *vss.VSSSession, durationMs int64) *vss.VSSMetadata {
	if session == nil {
		return nil
	}
	return &vss.VSSMetadata{
		ShadowCopyID: session.ID,
		CreationTime: session.CreatedAt,
		Writers:      session.Writers,
		ExposedPaths: session.ShadowPaths,
		// Copied, not derived: ExposedPaths lists only the volumes that
		// SUCCEEDED, so a volume with no shadow device is indistinguishable
		// from one that was never requested. Omitting this was how a
		// partially-snapshotted run reached the server looking clean.
		UnprotectedVolumes: session.UnprotectedVolumes,
		Warnings:           session.Warnings,
		DurationMs:         durationMs,
	}
}

// vssCreationFailureWarning is the server-visible note for the worst VSS
// outcome, which used to be the quietest one: when CreateShadowCopy fails
// outright there is no VSSMetadata to send at all, so without this the run
// reaches the server indistinguishable from a clean VSS-backed backup — every
// path read live, every locked file at risk of being skipped, and nothing
// anywhere saying so. The per-path warning raised after the shadow-path
// rewrite only fires when a session DID start, so it cannot cover this branch.
func vssCreationFailureWarning(vssErr error) string {
	return "VSS shadow copy could not be created, so every path was read from the live volume, " +
		"where in-use files can be skipped or captured torn: " + vssErr.Error()
}

// removeWarning withdraws a previously appended fragment from job.Warning,
// repairing the "; " separators so the remaining notes read unchanged. Used
// when a note that was raised as a degradation warning is later promoted to
// the job's fatal error and would otherwise be reported twice (#5415).
// systemStateNotCollectedPrefix frames a failed system-state collection for
// the operator. It is shared by the degradation warning (mixed runs, where the
// run still completes) and the fatal error (state-only runs) so the two say
// the same thing and the reason is reported exactly once — see #5415.
const systemStateNotCollectedPrefix = "system state was not collected"

func removeWarning(job *BackupJob, fragment string) {
	if fragment == "" || job.Warning == "" {
		return
	}
	const sep = "; "
	w := job.Warning
	// Boundary-anchored, NOT strings.Split(w, sep): a fragment may itself
	// contain the separator (a collector that joins several sub-reasons with
	// "; " is exactly the shape most likely to appear), and splitting shreds
	// it into pieces that no longer equal the fragment, so the removal
	// silently no-ops and #5415 regresses. Anchoring on the separator also
	// stops a fragment that is a mid-word substring of a neighbour from
	// matching. Exactly one occurrence is removed.
	switch {
	case w == fragment:
		job.Warning = ""
	case strings.HasPrefix(w, fragment+sep):
		job.Warning = w[len(fragment)+len(sep):]
	case strings.HasSuffix(w, sep+fragment):
		job.Warning = w[:len(w)-len(sep)-len(fragment)]
	default:
		if i := strings.Index(w, sep+fragment+sep); i >= 0 {
			job.Warning = w[:i] + w[i+len(sep)+len(fragment):]
		}
	}
}

// warnJournalUnusable reports a checkpoint journal that could not be restarted
// (see errJournalUnusable). The run still completes, but if it dies nothing
// records how far it got, so the job says so.
func warnJournalUnusable(job *BackupJob, err error, onFull func()) {
	if onFull != nil && localDiskFull(err) {
		onFull()
		return
	}
	log.Warn("checkpoint journal could not be restarted, proceeding without resume support", "error", err.Error())
	appendWarning(job, warnJournalCheckpointingDisabled+": the checkpoint journal could not be created, often because the disk is full; this run started a new snapshot and cannot resume if interrupted")
}

func appendWarningOnce(job *BackupJob, fragment string) {
	if !strings.Contains(job.Warning, fragment) {
		appendWarning(job, fragment)
	}
}

func appendWarning(job *BackupJob, fragment string) {
	if fragment == "" {
		return
	}
	if job.Warning != "" {
		job.Warning += "; " + fragment
	} else {
		job.Warning = fragment
	}
}

// startRunKeepalive launches a best-effort heartbeat goroutine that re-emits a
// zero-progress notice via onProgress every progressKeepaliveInterval, covering
// the long pre-upload phases of a run (VSS creation, system-state collection,
// tree walk, previous-manifest download) that emit no progress of their own.
// Without it the API's stale-progress reaper can fail a healthy job before its
// first upload. onProgress==nil yields a no-op stop func. The returned stop
// func is idempotent and joins the goroutine (no leak); callers must stop it
// before the upload loop's own live-counter keepalive begins so the two never
// emit concurrently.
func startRunKeepalive(ctx context.Context, onProgress ProgressFn) (stop func()) {
	if onProgress == nil {
		return func() {}
	}
	ticker := time.NewTicker(progressKeepaliveInterval)
	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		for {
			select {
			case <-stopCh:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				// Totals are unknown until the scan completes; a zero heartbeat
				// exists purely to refresh the server's last_progress_at during
				// the pre-upload phases. filesDone stays 0, so nothing the loop
				// later reports can appear to go backwards. This keepalive only
				// runs before the snapshot is created, so it never has an ID.
				onProgress(RunProgress{})
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			ticker.Stop()
			close(stopCh)
			<-doneCh
		})
	}
}

// journalHomeDirFn/journalDataDirFn are test seams over the secure journal
// dir fallback chain (there is no way to make os.UserHomeDir AND the
// compiled-in config data dir both unavailable from a test otherwise).
var (
	journalHomeDirFn = os.UserHomeDir
	journalDataDirFn = config.GetDataDir
)

// resolveJournalDir resolves staging and spool placement. For persistent
// checkpoints, protectedJournalDir passes an empty staging path.
// Precedence mirrors the heartbeat
// backup-result outbox's fallback chain (backupResultOutboxDir in
// internal/heartbeat), minus its final temp-dir fallback:
//
//  1. An explicitly configured StagingDir — the operator chose it, use it
//     as-is for staging and the spool only.
//  2. The per-user ~/.breeze dir, then the agent's config data dir — both
//     owned by the invoking user (root/SYSTEM for the helper), not
//     world-writable.
//  3. NOTHING (ok=false): if the only remaining option is os.TempDir(), the
//     run must not journal at all. A deterministic root-owned filename in a
//     world-writable directory is a symlink/tamper surface — a forged
//     journal can trigger remote snapshot cleanup or silent file skips —
//     and resume is an optimization, never worth that trade.
func resolveJournalDir(stagingDir string) (dir string, ok bool) {
	if strings.TrimSpace(stagingDir) != "" {
		return stagingDir, true
	}
	// A support session keeps all files in its private folder (the data dir
	// resolves there), not the per-user ~/.breeze dir that outlives it (#7629).
	if !config.UserWorkspaceActive() {
		if homeDir, err := journalHomeDirFn(); err == nil && strings.TrimSpace(homeDir) != "" {
			return filepath.Join(homeDir, ".breeze", "backup-journal"), true
		}
	}
	if dataDir := strings.TrimSpace(journalDataDirFn()); dataDir != "" {
		return filepath.Join(dataDir, "backup-journal"), true
	}
	return "", false
}

type backupFile struct {
	sourcePath   string
	snapshotPath string
	size         int64
	modTime      time.Time
	mode         os.FileMode
	// originalPath is sourcePath reconstructed back through a VSS shadow-copy
	// rewrite (see rewritePathsForVSS / originalPathsForVSS), i.e. the real
	// on-disk path the user configured. Empty when VSS is off or this file
	// wasn't under a rewritten root — sourcePath IS already stable in that
	// case. This exists solely so the checkpoint journal has a stable resume
	// key: sourcePath itself is per-run-ephemeral under VSS (a fresh shadow
	// copy device path every run), so keying the journal on it would make
	// resume silently never match on Windows-with-VSS.
	originalPath string
	// kind is "" for a regular file, KindSymlink or KindDir for a
	// content-less entry — see SnapshotFile.Kind. linkTarget is the verbatim
	// os.Readlink result for a symlink. modeBits/owner are the full Unix
	// mode (perm + setuid/setgid/sticky) and uid/gid; nil/0 on Windows.
	kind       string
	linkTarget string
	modeBits   uint32
	owner      *FileOwner
	// pathUsers mirrors SnapshotFile.PathUsers.
	pathUsers *PathUsers
	// winAttrs mirrors SnapshotFile.WinAttrs — the preserved Windows file
	// attributes (#5407); 0 off Windows.
	winAttrs uint32
	// placeholder mirrors SnapshotFile.Placeholder — see that field's doc
	// comment (snapshot.go). Set only via contentlessEntry for a KindDir
	// entry the walker force-recorded because the directory matched an
	// exclude pattern (#5493).
	placeholder bool
	// sd is this entry's captured NTFS security descriptor (self-relative
	// bytes, via fileSecurity), nil when CaptureSecurityDescriptors is off,
	// the platform is not Windows, the entry is a symlink (out of scope —
	// see Part 0 Global Constraints), or capture failed for this one entry
	// (logged, never fails the backup — see capturePermission). Deduplicated into an
	// sdTable and reduced to SnapshotFile.SDIndex only at manifest-assembly
	// time (snapshot.go), because the table is per run.
	sd []byte
	// walkSlot belongs only to the current walk. Resolve it to sd before
	// assigning an independent slot in the snapshot descriptor table.
	walkSlot int
}

// fullModeBits keeps perm + setuid/setgid/sticky; everything else (type bits)
// is dropped so the value round-trips through os.Chmod.
func fullModeBits(mode os.FileMode) uint32 {
	return uint32(mode & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky))
}

// capturePermission returns path's security descriptor when
// m.config.CaptureSecurityDescriptors is set, else nil. A capture error is
// counted at manifest emission. It never fails the backup. The
// file/directory's CONTENT (or, for a directory, its presence) is still
// backed up normally. The capture privileges are held for the walk by
// collectBackupFilesFromPaths, not here.
func (m *BackupManager) capturePermission(path string, table *sdTable, report *permissionReport) []byte {
	if !m.config.CaptureSecurityDescriptors {
		return nil
	}
	read := m.readSecurity
	if read == nil {
		read = fileSecurity
	}
	sd, err := read(path)
	if err != nil {
		report.reads.record("Windows refused to read permissions for this item. Backup will continue.", path, err)
		return nil
	}
	if table != nil && len(sd) > 0 {
		slot := table.index(sd)
		if slot == sdOverflow {
			return []byte(overflowRecord)
		}
		return table.blobs[slot-1]
	}
	return sd
}

// windowsDirNeedsEntry is dirNeedsEntry's decision for a NON-empty Windows
// directory, where mode/owner carry nothing a restore would lose. It needs
// an entry when security-descriptor capture is on (sdCapture: EVERY
// directory gets one, so its descriptor has an entry to attach SDIndex to)
// or when it carries a preserved attribute such as Hidden or System
// (winAttrs, #6506) — without an entry nothing on the restore side can put
// the attribute back, and a hidden %APPDATA%-style tree comes back visible.
func windowsDirNeedsEntry(sdCapture bool, winAttrs uint32) bool {
	return sdCapture || winAttrs != 0
}

// dirNeedsEntry decides whether a directory gets its own manifest entry:
// empty directories always (nothing else recreates them); otherwise only
// when mode/owner differ from the MkdirAll default the restore would apply.
// On Windows see windowsDirNeedsEntry.
func dirNeedsEntry(info os.FileInfo, owner *FileOwner, empty, sdCapture bool) bool {
	if empty {
		return true
	}
	if runtime.GOOS == "windows" {
		return windowsDirNeedsEntry(sdCapture, winFileAttrs(info))
	}
	if fullModeBits(info.Mode()) != 0o755 {
		return true
	}
	if owner == nil {
		return false
	}
	// Compare against the CURRENT PROCESS's own effective owner rather than
	// a hardcoded 0:0: a restore's MkdirAll creates directories owned by
	// whichever identity runs it. In production both the whole-machine
	// backup and the bare-metal restore run as root, so this reduces to
	// "owner != 0:0" exactly as designed. Hardcoding 0:0 instead would flag
	// EVERY non-empty directory a non-root run walks (dev machines, and
	// this package's own test suite on a non-root CI runner) as needing an
	// entry, since every directory is legitimately owned by that non-root
	// user — a false positive on every single directory, not a rare edge
	// case.
	return owner.UID != os.Geteuid() || owner.GID != os.Getegid()
}

// inventoryRequest is opt-in. A seed walk streams records to visit without
// allocating a backupFile slice. No ordinary run supplies this request.
type inventoryRequest struct {
	checkpoint               *seedCheckpoint
	stateRoot                *os.Root
	ctx                      context.Context
	stateDir, layout, filter string
	excludes                 []string
	shadows                  map[string]string
	coverage                 seedinventory.Coverage
	progress                 func(seedinventory.Progress)
	visit                    func(seedinventory.Record) error
	sourceLiveness           sourceLivenessFn
}

func (m *BackupManager) collectInventory(req *inventoryRequest) error {
	state := req.stateRoot
	if state == nil {
		root, err := openStateRoot(req.stateDir)
		if err != nil {
			return err
		}
		defer func() { _ = root.Close() }()
		state = root
	}
	dir, release, err := lockInventoryLayout(state, req.layout)
	if err != nil {
		return err
	}
	// A seed upload outlives the inventory scan. Transfer the layout
	// lock and pinned handle together until the slice has drained.
	if cp := req.checkpoint; cp != nil && req.stateRoot != nil {
		if err := cp.holdLayout(dir, release); err != nil {
			return err
		}
	} else {
		defer func() { _ = dir.Close() }()
		defer release()
	}
	saved := false
	for _, name := range seedinventory.StateFiles() {
		exists, err := stateFileExists(dir, name)
		if err != nil {
			return err
		}
		saved = saved || exists && (name == "cursor" || name == "segments" || name == "directories")
	}
	roots, _ := walkRoots(m.config.Paths, req.shadows)
	liveRoots, _ := walkRoots(m.config.Paths, nil)
	for i, root := range roots {
		if root != "" {
			roots[i] = cleanBackupRoot(root)
		}
	}
	dirs := append(m.runExclusions(req.ctx), req.stateDir)
	dirs = withJournalShadows(dirs, req.shadows)
	excludes := m.runExcludes(req.excludes)
	// Bind resumed selections to the effective policy even when the caller's
	// filter fingerprint is unchanged. Leave a missing fingerprint invalid.
	filter := req.filter
	if filter != "" {
		filter = fmt.Sprintf("%x", sha256.Sum256(fmt.Appendf(nil, "%q %q", filter, excludes)))
	}
	// Use the same volume spelling as the streaming walk, even when the
	// configured drive letter differs in case from the VSS volume map.
	var joinRoots []string
	if req.coverage != nil || req.checkpoint != nil {
		joinRoots = make([]string, len(roots))
		for i, root := range roots {
			joinRoots[i] = livePathForVSS(root, req.shadows)
			if req.checkpoint != nil {
				req.checkpoint.liveRoots[fmt.Sprintf("path_%d", i)] = joinRoots[i]
			}
		}
	}
	var beforeReset func() error
	if cp := req.checkpoint; cp != nil && cp.coverage.Ordinal > 1 && saved {
		beforeReset = func() error { return checkVolumes(req.ctx, state, dir, roots) }
	}
	err = seedinventory.RunDetailed(req.ctx, seedinventory.Options{
		BeforeReset:      beforeReset,
		FreeSpaceForTest: seedParentFreeSpace,
		JoinRoots:        joinRoots,
		Dir:              dir.Name(), StateRoot: dir, LayoutFingerprint: req.layout, FilterFingerprint: filter,
		Roots: roots, LiveRoots: liveRoots, StateDirs: dirs, Exclude: newExcludeMatcher(excludes).matches,
		Coverage: req.coverage, Progress: req.progress, EnterWalk: m.enterBackupWalk,
		SourceGone: func() error { return req.sourceLiveness.anyGone(roots) },
		Never:      neverBackedUp,
		Skip: func(path string, info os.FileInfo) bool {
			if info.Mode()&os.ModeSymlink != 0 {
				return false // recorded as a link by both walks
			}
			if info.IsDir() {
				_, skip := notStoredLocally(path, info)
				return skip
			}
			_, skip := skipBackupDataFile(path, info)
			return skip
		},
	}, req.visit)
	if err == nil && req.checkpoint != nil {
		return req.checkpoint.unknown(dir)
	}
	return err
}

func (m *BackupManager) collectBackupFiles(inventory ...*inventoryRequest) ([]backupFile, error) {
	if len(inventory) > 0 {
		if len(inventory) != 1 || inventory[0] == nil {
			return nil, errors.New("expected one inventory request")
		}
		return nil, m.collectInventory(inventory[0])
	}
	roots, _ := walkRoots(m.config.Paths, nil)
	return m.collectBackupFilesFromPaths(context.Background(), roots, newExcludeMatcher(m.config.Excludes), nil)
}

// isWithinDir reports whether path IS dir, or lies somewhere inside it.
// Used to hard-exclude this run's own checkpoint-journal directory from the
// backup walk (see collectBackupFilesFromPaths's journalDirs parameter)
// independent of any user-configured exclude pattern: a live journal file
// growing while the walker is mid-scan is exactly the #5581 failure mode,
// and this guard must keep working even when an operator edits or removes
// the whole-machine preset excludes that also target this directory
// (apps/web/.../backupTabPresets.ts) by name. An unresolvable relative path
// (different volumes on Windows, etc.) is treated as "not within" — the
// same fail-open default filepath.Rel errors already get everywhere else in
// this file.
func isWithinDir(path, dir string) bool {
	if dir == "" {
		return false
	}
	path = filepath.Clean(path)
	dir = filepath.Clean(dir)
	if path == dir {
		return true
	}
	rel, err := filepath.Rel(dir, path)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// isWithinAnyDir reports whether path is within (or equal to) any of dirs —
// see isWithinDir. collectBackupFilesFromPaths passes both the journal's
// literal directory and, on a VSS run, its shadow-copy-rewritten form
// (#5583 review fix): the walker only ever visits ONE of those two forms
// depending on whether VSS is active, but journalDirs carries both
// unconditionally, so this must check every candidate rather than just the
// first.
func isWithinAnyDir(path string, dirs []string) bool {
	for _, dir := range dirs {
		if isWithinDir(path, dir) {
			return true
		}
	}
	return false
}

// shadowDevicePrefix is the Win32 form every VSS shadow-copy device root takes
// (vss.CreateShadowCopy returns VSS_SNAPSHOT_PROP.SnapshotDeviceObject
// verbatim, e.g. `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy26`).
const shadowDevicePrefix = `\\?\GLOBALROOT\Device\`

// shadowDeviceRoot reports whether p names a shadow-copy DEVICE ROOT — the
// device object itself, with or without trailing separators, and nothing
// below it — and returns it with every trailing separator removed. A path
// UNDER the device (`...ShadowCopy26\Windows`) is not a root. Pure string
// logic, no filepath calls, so it behaves identically on every GOOS.
func shadowDeviceRoot(p string) (string, bool) {
	t := strings.TrimRight(p, `\/`)
	if len(t) <= len(shadowDevicePrefix) || !strings.EqualFold(t[:len(shadowDevicePrefix)], shadowDevicePrefix) {
		return "", false
	}
	if strings.ContainsAny(t[len(shadowDevicePrefix):], `\/`) {
		return "", false
	}
	return t, true
}

// cleanBackupRoot is filepath.Clean for a configured (or VSS-rewritten)
// backup root, except that a shadow-copy device root keeps exactly one
// trailing separator.
//
// A whole-machine Windows run backs up `C:\` under VSS, which
// rewritePathsForVSS turns into `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopyN\`.
// filepath.Clean strips that trailing separator (Windows treats
// `\\?\GLOBALROOT` as the volume and the device name as an ordinary
// component), and the bare device name is a device object, not a directory:
// os.Stat on it fails with "Incorrect function", so every whole-machine VSS
// backup failed before walking a single file. With the separator it names
// the shadow volume's root directory, which stats, walks and reads like any
// other directory. Only the ROOT needs this — every path below it is a normal
// directory path, and filepath.Join/Clean on those is correct.
func cleanBackupRoot(root string) string {
	if dev, ok := shadowDeviceRoot(root); ok {
		return dev + `\`
	}
	return filepath.Clean(root)
}

// journalDirs, when non-empty, are every path form that identifies this
// run's own checkpoint-journal directory: the literal directory (see
// resolveJournalDir) and, on a VSS run, its shadow-copy-rewritten form —
// the walker below visits the REWRITTEN backupPaths under VSS, never the
// literal ones, and VSS snapshots the whole volume, so the shadow copy also
// contains whatever the journal directory held at snapshot time (#5583).
// Every directory's subtree is skipped entirely regardless of excl, so the
// walker never captures the very journal file this run is writing to (or
// another run's, in the same directory) as ordinary backup content. Empty
// for callers with no journal context (the collectBackupFiles() test/legacy
// helper above).
//
// It discards the skipped-reparse-point record; runBackup uses
// collectBackupFilesWithSkips so that record reaches the job's Warning.
func (m *BackupManager) collectBackupFilesFromPaths(ctx context.Context, paths []string, excl *excludeMatcher, journalDirs []string) ([]backupFile, error) {
	files, _, err := m.collectBackupFilesWithSkips(ctx, paths, excl, journalDirs)
	return files, err
}

// Both walks expose placeholders on the walking thread before classifying
// entries, so an unhydrated file cannot look like ordinary local data.
func (m *BackupManager) enterBackupWalk() func() {
	restore := exposePlaceholdersForWalk()
	if !m.config.CaptureSecurityDescriptors {
		return restore
	}
	releasePrivileges := enableCaptureSDPrivileges()
	return func() { releasePrivileges(); restore() }
}

// skipBackupDataFile handles non-directory entries after link handling.
// Mount points and junctions are never data files, while
// local WOF and cloud files may be read through their filter (#7326).
// A skipped Unix special file has no reparse kind to report.
func skipBackupDataFile(path string, info os.FileInfo) (skippedReparsePoint, bool) {
	if sp, skip := notStoredLocally(path, info); skip {
		return sp, true
	}
	if info.Mode().IsRegular() {
		return skippedReparsePoint{}, false
	}
	sp, classified := skippedReparsePointFor(path, info)
	if !classified {
		return skippedReparsePoint{}, true
	}
	skip := !captureAsDataFile(&sp)
	return sp, skip
}

// collectBackupFilesWithSkips is collectBackupFilesFromPaths plus a record of
// every reparse point the walk skipped (#7051): junctions, volume mount points
// and other reparse points Go reports as os.ModeIrregular. Those are neither
// traversed nor captured, but no longer silently. WOF-compressed and local
// cloud files are the exception: they are data files and are captured, and
// unhydrated cloud placeholders are skipped without being read (#7326,
// placeholder.go). The returned *reparseSkips is never nil.
func (m *BackupManager) collectBackupFilesWithSkips(ctx context.Context, paths []string, excl *excludeMatcher, journalDirs []string) ([]backupFile, *reparseSkips, error) {
	return m.collectWithPermissions(ctx, paths, excl, journalDirs, &permissionReport{}, nil)
}

func (m *BackupManager) collectWithPermissions(ctx context.Context, paths []string, excl *excludeMatcher, journalDirs []string, report *permissionReport, scanned func()) ([]backupFile, *reparseSkips, error) {
	sink := &walkSink{}
	sink.scanned = scanned
	skips, err := m.walkWithPermissions(ctx, paths, excl, journalDirs, sink, report)
	if errors.Is(err, errBackupStopped) {
		return sink.files, skips, err
	}
	return sink.sortedFiles(), skips, err
}

func (m *BackupManager) walkBackupFiles(ctx context.Context, paths []string, excl *excludeMatcher, journalDirs []string, sink *walkSink, streaming ...*streamRun) (*reparseSkips, error) {
	return m.walkWithPermissions(ctx, paths, excl, journalDirs, sink, &permissionReport{}, streaming...)
}

func (m *BackupManager) walkWithPermissions(ctx context.Context, paths []string, excl *excludeMatcher, journalDirs []string, sink *walkSink, permissions *permissionReport, streaming ...*streamRun) (*reparseSkips, error) {
	var table *sdTable
	if sink.sorted != nil {
		// Spilled walks intern at insertion so only a slot goes to disk.
		if m.config.SystemStateEnabled {
			sink.permissions = newSDTable()
		}
		defer func() { permissions.rejected = sink.permissions.overflow }()
	} else if m.config.CaptureSecurityDescriptors && !m.config.SystemStateEnabled {
		table = newFileSDTable()
		defer func() { permissions.rejected = table.overflow }()
	}
	defer func() { permissions.reads.summarize("read") }()
	capture := func(name string) []byte { return m.capturePermission(name, table, permissions) }
	skips := newReparseSkips()
	release := m.enterBackupWalk()
	defer release()

	var errs []error
	unknown := func(string) error { return nil }
	skipped := unknown
	var rec *streamRun
	var trial bool
	var checks map[int]seedinventory.RootIdentity
	var replaced replacedRoots
	var emptyDirs *extsort.Sorter
	empty := map[int]bool{}
	add := sink.add
	var linkPath linkPathReader
	report := func(err error) { errs = append(errs, err) }
	never := neverBackedUp
	if len(streaming) > 0 {
		r := streaming[0]
		never = func(name string) bool { return neverBackedUp(livePathForVSS(name, r.shadows)) }
		report = r.recordScan
		if r.seed != nil && r.seed.reconcile != nil {
			rec = r
			defer func() {
				if emptyDirs != nil {
					_ = emptyDirs.Close()
				}
			}()
			trial = r.seed.autoSlice()
			if !trial {
				var err error
				checks, err = r.reconcileRoots(ctx, paths)
				if err != nil {
					return skips, err
				}
				replaced, err = r.findReplacedRoots(ctx, paths, checks)
				if err != nil {
					return skips, err
				}
			}
			skipped = func(name string) error { return r.seed.protectPath(livePathForVSS(name, r.shadows), true) }
			unknown = func(name string) error { return r.seed.unknownPath(livePathForVSS(name, r.shadows)) }
		}
		if r.shadows != nil {
			add = func(f backupFile) error {
				// The mapping can be an identity. Only an unmatched path
				// leaves originalPath empty, as in originalPathsForVSS.
				if live, matched := mappedPathForVSS(f.sourcePath, r.shadows); matched {
					f.originalPath = live
				}
				return sink.add(f)
			}
		}
	}

	for idx, root := range paths {
		if err := ctx.Err(); err != nil {
			return skips, errBackupStopped
		}
		if root == "" {
			report(fmt.Errorf("backup path at index %d is empty", idx))
			continue
		}
		cleanRoot := cleanBackupRoot(root)
		var info os.FileInfo
		var err error
		volumeGap, directoryLink := false, false
		var rootVolume uint64
		if rec == nil || trial {
			info, err = literalpath.Stat(cleanRoot)
			if trial && err == nil {
				// Follow a selected link exactly as the ordinary walk does.
				// Record the link itself for the next slice's Lstat check.
				actual, e := literalpath.Lstat(cleanRoot)
				if e != nil {
					return skips, errors.Join(errTrialUnavailable, e)
				}
				rootVolume, e = rec.seed.reconcile.volumes.Observe(idx, "", cleanRoot, actual, 0)
				if e != nil {
					return skips, errors.Join(errTrialUnavailable, e)
				}
				directoryLink = info.IsDir() && actual.Mode()&os.ModeSymlink != 0
			}
		} else {
			info, err = literalpath.Lstat(cleanRoot)
			if prior, ok := checks[idx]; ok && err == nil {
				err = prior.Check(cleanRoot, info)
			}
			if err == nil && info.Mode()&os.ModeSymlink != 0 {
				// Selected file links use target data on the initial and ordinary walks.
				if !checks[idx].File {
					err = errors.New("unexpected root link")
				} else {
					info, err = literalpath.Stat(cleanRoot)
					// walkTree uses Lstat and captures a directory link itself.
					directoryLink = err == nil && info.IsDir()
				}
			}
			if err == nil && checks[idx].File && !info.IsDir() && info.Mode()&os.ModeIrregular != 0 {
				// The walk captures a junction itself, as on an ordinary run.
				if target, e := literalpath.Stat(cleanRoot); e == nil && target.IsDir() {
					info, directoryLink = target, true
				}
			}
			if errors.Is(err, seedinventory.ErrVolumeChanged) {
				report(fmt.Errorf("unverified root %s: %w", cleanRoot, err))
				if err = rec.seed.volumeGap(livePathForVSS(cleanRoot, rec.shadows)); err != nil {
					return skips, err
				}
				volumeGap = true
			}
		}
		if replaced.kept[idx] || errors.Is(err, seedinventory.ErrNotDirectory) {
			if err := rec.keepReplacedRoot(idx); err != nil {
				return skips, err
			}
			continue
		}
		if err == nil && (directoryLink || !info.IsDir()) && replaced.leaf(cleanRoot) {
			continue // reported with the folder below it whose content is kept
		}
		if err != nil {
			if !replaced.gone[idx] {
				if err := unknown(cleanRoot); err != nil {
					return skips, err
				}
			}
			report(fmt.Errorf("failed to stat backup path %s: %w", cleanRoot, err))
			continue
		}

		rootLabel := fmt.Sprintf("path_%d", idx)
		if !info.IsDir() {
			if never(cleanRoot) {
				skips.systemFiles++
				continue
			}
			if sp, skip := skipBackupDataFile(cleanRoot, info); skip {
				if err := skipped(cleanRoot); err != nil {
					return skips, err
				}
				if sp.kind == reparseKindNotLocal {
					skips.addNotLocal(sp)
				} else if sp.kind != "" {
					skips.add(sp)
				}
				continue
			}
			relPath := filepath.Base(cleanRoot)
			if excl.matches(relPath) || isWithinAnyDir(cleanRoot, journalDirs) {
				continue
			}
			snapshotPath := filepath.ToSlash(filepath.Join(rootLabel, relPath))
			if err := add(backupFile{
				sourcePath:   cleanRoot,
				snapshotPath: snapshotPath,
				size:         info.Size(),
				modTime:      info.ModTime(),
				mode:         info.Mode(),
				modeBits:     fullModeBits(info.Mode()),
				owner:        fileOwner(info),
				winAttrs:     winFileAttrs(info),
				sd:           capture(cleanRoot),
			}); err != nil {
				return skips, err
			}
			continue
		}

		// walkedDir/dirs/childCount defer the "does this directory need its
		// own manifest entry" decision until leaving each directory: emptiness is
		// only known once every child has been visited (see dirNeedsEntry).
		// childCount on each active parent counts only
		// children that actually make it into the backup (non-excluded
		// files/symlinks/subdirs) — an excluded child, file or directory,
		// does NOT count. That matters two ways (#5493):
		//   - a directory whose children are ALL excluded (e.g. a cache dir
		//     holding only *.tmp files under a "*.tmp" exclude) still reads
		//     as empty and gets its own manifest entry, same as a directory
		//     that was always empty.
		//   - on a whole-machine run, an excluded directory (walkedDir.forced)
		//     is force-recorded regardless of childCount/mode — its contents
		//     are skipped, but the directory's presence, mode, and ownership
		//     still need to survive a rebuild. This is what keeps mount
		//     points like /proc, /tmp, and /var/tmp (whole-machine preset
		//     excludes) present after a bare-metal restore: nothing else in
		//     the manifest recreates them, and systemd/update-initramfs
		//     require them to exist.
		type walkedDir struct {
			path, rel string
			volume    uint64
			// forced marks a directory that was itself pattern-excluded
			// (never the journal dir — see the walker below, which checks
			// journalDirs first and returns before this can be set for
			// it): it always gets a manifest entry — mode and ownership
			// recorded, contents skipped — bypassing dirNeedsEntry's
			// "would the default MkdirAll suffice" check, since nothing
			// else will ever recreate this directory. Carried into the
			// resulting backupFile/SnapshotFile as Placeholder, which
			// restore uses to avoid re-permissioning an already-existing
			// directory (review fix, #5493).
			forced        bool
			listingFailed bool
			childCount    int
		}
		var dirs []walkedDir
		countChild := func(path string, delta int) {
			if n := len(dirs); n > 0 && dirs[n-1].path == filepath.Dir(path) {
				dirs[n-1].childCount += delta
			}
		}

		if rec != nil {
			if !trial {
				if sp, skip := notStoredLocally(cleanRoot, info); skip {
					skips.addNotLocal(sp)
					if err := skipped(cleanRoot); err != nil {
						return skips, err
					}
					continue
				}
			}
			if !directoryLink && (!volumeGap || rec.autoSliceEnabled()) {
				// A changed volume already has an error and a protected gap.
				empty[idx] = volumeGap
			}
		}
		err = walkTree(cleanRoot, sink.options, func(path string, entry fs.DirEntry, walkErr error) error {
			if err := ctx.Err(); err != nil {
				return errBackupStopped
			}
			if rec != nil && !trial && walkErr == nil && path == cleanRoot {
				if directoryLink && entry.Type()&(os.ModeSymlink|os.ModeIrregular) == 0 || !directoryLink && !entry.IsDir() {
					walkErr = errors.New("root changed kind during walk")
				}
			}
			if walkErr != nil {
				// An unreadable directory already has explicit absence evidence.
				// Do not count it again as a possibly empty mount.
				if n := len(dirs); rec != nil && rec.seed.autoSlice() && n > 0 && dirs[n-1].path == path {
					dirs[n-1].listingFailed = true
				}
				delete(empty, idx)
				report(fmt.Errorf("walk error for %s: %w", path, walkErr))
				return unknown(path)
			}
			relPath, relErr := filepath.Rel(cleanRoot, path)
			if relErr != nil {
				delete(empty, idx)
				report(fmt.Errorf("failed to resolve relative path for %s: %w", path, relErr))
				return unknown(path)
			}
			slashRel := filepath.ToSlash(relPath)
			if entry.IsDir() {
				if path == cleanRoot {
					return nil
				}
				// An excluded directory's CONTENTS are skipped entirely
				// (fs.SkipDir), not just its immediate files (#2418). The
				// journal-dir check rides the same fs.SkipDir path so the
				// whole checkpoint journal subtree — not just files that
				// happen to match a glob — is pruned in one step (#5581).
				//
				// The journal-dir check runs FIRST and unconditionally wins
				// (review fix): the journal directory is this run's own
				// ephemeral bookkeeping location and must NEVER appear in
				// the manifest at all — not even if it also happens to
				// match a user-configured exclude pattern (e.g. an explicit
				// "**/backup-journal/**" exclude, or simply a pattern broad
				// enough to catch it incidentally). Checking journalDirs
				// first, and returning before excludedByPattern is even
				// evaluated, means that combination can never accidentally
				// force an entry for it — see
				// TestRunBackupContext_JournalHardExclude_MatchesVSSShadowPath
				// and TestRunBackupContext_JournalHardExclude_WinsOverMatchingUserExclude.
				//
				// Only THEN, on whole-machine runs, is an excluded directory
				// force-recorded (see walkedDir.forced above): it
				// represents a real, user-owned filesystem location (e.g.
				// /proc, /tmp under the whole-machine preset) that a
				// rebuild must still recreate.
				if isWithinAnyDir(path, journalDirs) {
					return fs.SkipDir
				}
				delete(empty, idx)
				if excl != nil && excl.matches(slashRel) {
					// File selections omit the directory itself, including when
					// rebuilding a seed inventory after a policy change.
					if m.config.SystemStateEnabled {
						dirs = append(dirs, walkedDir{path: path, rel: slashRel, forced: true})
					}
					return fs.SkipDir
				}
				// A directory with no local representation (RECALL_ON_OPEN,
				// #7326) is not descended: enumerating it would fetch it,
				// and nothing under it is on this machine.
				var volume uint64
				dinfo, infoErr := entry.Info()
				if infoErr == nil {
					if sp, skip := notStoredLocally(path, dinfo); skip {
						skips.addNotLocal(sp)
						if err := skipped(path); err != nil {
							return err
						}
						return fs.SkipDir
					}
					if trial {
						parent := rootVolume
						if n := len(dirs); n > 0 {
							parent = dirs[n-1].volume
						}
						if rec.mountStat != nil {
							dinfo, infoErr = rec.mountStat(path)
						}
						if infoErr == nil {
							volume, infoErr = rec.seed.reconcile.volumes.Observe(idx, relPath, path, dinfo, parent)
						}
					}
				}
				if rec != nil && infoErr != nil {
					if trial {
						if !errors.Is(infoErr, fs.ErrNotExist) {
							return errors.Join(errTrialUnavailable, infoErr)
						}
						// The ordinary walk counted the child before trying to
						// list it. Keep the gap for a possible checkpoint.
						countChild(path, 1)
					}
					report(fmt.Errorf("failed to read info for %s: %w", path, infoErr))
					if err := unknown(path); err != nil {
						return err
					}
					return fs.SkipDir
				}
				countChild(path, 1)
				dirs = append(dirs, walkedDir{path: path, rel: slashRel, volume: volume})
				return nil
			}
			// A file or link at a former mount point would block restore
			// of every carried child. Treat it like a root that changed kind.
			if rec != nil && checks[idx].Mount(relPath) {
				return nil
			}
			if excl.matches(slashRel) || isWithinAnyDir(path, journalDirs) {
				return nil
			}
			delete(empty, idx)
			if never(path) {
				skips.systemFiles++
				return nil
			}
			countChild(path, 1)
			if replaced.leaf(path) {
				return nil // the content of that selected folder is kept instead
			}
			snapshotPath := filepath.ToSlash(filepath.Join(rootLabel, relPath))
			info, err := entry.Info() // Lstat semantics: never follows the link
			if err != nil {
				report(fmt.Errorf("failed to read info for %s: %w", path, err))
				return unknown(path)
			}
			if entry.Type()&os.ModeSymlink != 0 {
				target, linkErr := literalpath.Readlink(path)
				if linkErr != nil {
					report(fmt.Errorf("failed to read symlink %s: %w", path, linkErr))
					return unknown(path)
				}
				if path == cleanRoot { // A selected link to a file does not get here.
					skips.linkedRoots = append(skips.linkedRoots, linkedRoot{index: idx, target: target})
				}
				return add(backupFile{
					sourcePath: path, snapshotPath: snapshotPath, modTime: info.ModTime(), mode: info.Mode(),
					kind: KindSymlink, linkTarget: target, owner: fileOwner(info), pathUsers: linkPath.users(path, info, target), winAttrs: winFileAttrs(info),
				})
			}
			if sp, skip := skipBackupDataFile(path, info); skip {
				// A skipped entry cannot make its parent non-empty. Junctions
				// have their own manifest array ignored by older readers, so
				// preserve their parent directory entry as well (#7325).
				countChild(path, -1)
				if sp.kind == reparseKindNotLocal {
					skips.addNotLocal(sp)
				} else if sp.kind != "" {
					if path == cleanRoot { // Also when it is not captured, such as a mount point.
						skips.linkedRoots = append(skips.linkedRoots, linkedRootAt(idx, sp))
					}
					if j, captured := capturedJunction(&sp, info); captured {
						// A folder replaced by a drive-path junction is now a link.
						// Reconcile drops its old entries just as an ordinary run does.
						skips.junctions = append(skips.junctions, j)
						return nil
					} else {
						skips.add(sp)
					}
				}
				return skipped(path)
			}
			return add(backupFile{
				sourcePath:   path,
				snapshotPath: snapshotPath,
				size:         info.Size(),
				modTime:      info.ModTime(),
				mode:         info.Mode(),
				modeBits:     fullModeBits(info.Mode()),
				owner:        fileOwner(info),
				winAttrs:     winFileAttrs(info),
				sd:           capture(path),
			})
		}, func(path string) error {
			if len(dirs) == 0 || dirs[len(dirs)-1].path != path {
				return nil
			}
			d := dirs[len(dirs)-1]
			dirs = dirs[:len(dirs)-1]
			info, statErr := literalpath.Lstat(d.path)
			if statErr != nil {
				permissions.folders++
				if rec != nil {
					report(fmt.Errorf("failed to stat directory %s: %w", path, statErr))
				}
				return unknown(path)
			}
			if rec != nil && rec.base != nil && !trial && !checks[idx].Recorded && !d.forced && !d.listingFailed && d.childCount == 0 {
				if emptyDirs == nil {
					emptyDirs = rec.seed.spool.New(rec.seed.sortBudget, walkLess)
				}
				if err := emptyDirs.Add(emptyDirRow(livePathForVSS(path, rec.shadows))); err != nil {
					return err
				}
			}
			owner := fileOwner(info)
			// A forced (pattern-excluded — never the journal dir, see the
			// walker above) entry always gets recorded — dirNeedsEntry's
			// emptiness/mode/owner heuristics are about whether the default
			// restore behavior (MkdirAll 0755) would already recreate it
			// correctly; an excluded directory is never recreated by
			// anything else in the manifest, so it always needs its own
			// entry regardless of what dirNeedsEntry would say. It is also
			// marked Placeholder (review fix, #5493): restore must only
			// apply its mode/owner when creating it fresh, never re-apply
			// them over a directory a customer may have deliberately
			// reconfigured since the backup — see SnapshotFile.Placeholder.
			if !d.forced && !dirNeedsEntry(info, owner, d.childCount == 0, m.config.CaptureSecurityDescriptors) {
				// Restore creates this directory implicitly. A file at the same
				// path in the base has changed kind, not vanished.
				if len(streaming) > 0 {
					r := streaming[0]
					if r.seed != nil && r.seed.reconcile != nil {
						return r.seed.reconcile.mark(livePathForVSS(path, r.shadows), implicitDir)
					}
				}
				return nil
			}
			snapshotPath := filepath.ToSlash(filepath.Join(rootLabel, d.rel))
			return add(backupFile{
				sourcePath: d.path, snapshotPath: snapshotPath, modTime: info.ModTime(), mode: info.Mode(),
				kind: KindDir, modeBits: fullModeBits(info.Mode()), owner: owner, placeholder: d.forced,
				winAttrs: winFileAttrs(info), sd: capture(d.path),
			})
		})
		if err != nil {
			if errors.Is(err, errBackupStopped) {
				return skips, errBackupStopped
			}
			// Filesystem errors are handled by the callback. A spool failure
			// cannot be downgraded to a partial scan.
			return skips, err
		}
	}
	if emptyDirs != nil {
		if err := rec.checkEmptyDirs(ctx, emptyDirs); err != nil {
			return skips, err
		}
	}
	if len(empty) > 0 && rec.base != nil {
		if err := rec.checkEmptyRoots(ctx, empty); err != nil {
			return skips, err
		}
	}
	return skips, errors.Join(errs...)
}

// extractVolumes returns unique volume roots from a list of paths.
// e.g., ["C:\\Users\\data", "C:\\Logs", "D:\\Backups"] -> ["C:", "D:"]
//
// On Windows volumes compare by volumeKey and the first spelling seen is
// kept: `C:` and `c:` are one volume, and asking VSS to add it twice fails
// the whole snapshot set (#13803). shadowRootForVolume matches every
// spelling back to it with the same rule.
func extractVolumes(paths []string) []string {
	seen := make(map[string]struct{})
	var volumes []string
	for _, p := range paths {
		vol := volumeName(p)
		if vol == "" {
			continue
		}
		key := volumeKey(vol)
		if _, ok := seen[key]; !ok {
			seen[key] = struct{}{}
			volumes = append(volumes, vol)
		}
	}
	return volumes
}

// volumeKey is the one rule deciding whether two volume names are the same
// volume, used both to build the VSS volume list (extractVolumes) and to look
// a root up in the session's shadow map (shadowRootForVolume). Keeping it to
// one function matters: a dedupe that merged two names the lookup then told
// apart would leave the second reading the live volume. Case-insensitive on
// Windows, exact elsewhere.
func volumeKey(vol string) string {
	if runtime.GOOS != "windows" {
		return vol
	}
	return foldVolumeKey(vol)
}

// foldVolumeKey upper-cases ASCII letters only. Drive letters are ASCII, and
// leaving other letters alone means no two names are merged on the strength
// of a Unicode case mapping that Windows itself might not apply. Pure, so it
// is tested on every platform.
func foldVolumeKey(vol string) string {
	b := []byte(vol)
	for i, c := range b {
		if 'a' <= c && c <= 'z' {
			b[i] = c - ('a' - 'A')
		}
	}
	return string(b)
}

// shadowRootForVolume looks vol up in a VSS session's volume -> shadow map,
// which is keyed on the spelling extractVolumes kept. On Windows a root in
// another case (`c:\` against `C:`) still finds it (#13803); a miss reads
// the live volume, reported only by the live-read warning.
func shadowRootForVolume(shadowPaths map[string]string, vol string) (string, bool) {
	if shadow, ok := shadowPaths[vol]; ok {
		return shadow, true
	}
	key := volumeKey(vol)
	for k, shadow := range shadowPaths {
		if volumeKey(k) == key {
			return shadow, true
		}
	}
	return "", false
}

// noStagingIdx is the stagingIdx sentinel for a run with no system-state
// staging directory: no index is excluded from the VSS rewrite or from the
// live-read warning.
const noStagingIdx = -1

// reportableLiveReads selects, from rewritePathsForVSS's unmapped indices, the paths
// actually worth reporting.
//
// Two exclusions, both deliberate:
//
//   - stagingIdx, the system-state staging dir (#3025 added this exclusion;
//     #3026 extended it to the rewrite). The agent creates it itself during
//     this run, after the snapshot, so it is excluded from the rewrite and can
//     only ever be read live (see rewritePathsForVSS). That makes it an
//     expected member of the unmapped set on every run where VSS is active and
//     system-state collection succeeded, not a symptom of anything.
//   - Anything whose volume is not a local drive letter. VSS cannot snapshot a
//     UNC share, and filepath.VolumeName yields "" for a relative or
//     drive-rooted path, which extractVolumes never even requests. Reporting
//     those would fire on every run of an unchanged config, and a warning that
//     is always on is a warning operators learn to ignore.
//
// Split out as a pure function because the caller needs a real elevated
// Windows box and a live VSS provider to reach, so this is the only way the
// selection logic itself is testable.
func reportableLiveReads(paths []string, unmapped []int, stagingIdx int) []string {
	var liveReads []string
	for _, idx := range unmapped {
		if idx == stagingIdx || idx < 0 || idx >= len(paths) {
			continue
		}
		if !isLocalVolumePath(paths[idx]) {
			continue
		}
		liveReads = append(liveReads, paths[idx])
	}
	return liveReads
}

// isLocalVolumePath reports whether p is rooted on a local drive letter
// ("C:..."), the only shape VSS can snapshot and therefore the only shape
// whose absence from the shadow map is worth reporting.
func isLocalVolumePath(p string) bool {
	vol := volumeName(p)
	return len(vol) == 2 && vol[1] == ':'
}

// summarizeLiveReads renders the unmapped paths for an operator-facing message,
// capped like every other per-item summary in this file. The cap is not
// cosmetic: this string is promoted into job.Warning, which the IPC result
// bounding truncates and appends to (see cmd/breeze-backup/result_bounds.go),
// so an unbounded join can be cut mid-path or crowd out other diagnostics.
func summarizeLiveReads(paths []string) string {
	if len(paths) <= maxUploadFailureDetails {
		return strings.Join(paths, "; ")
	}
	return strings.Join(paths[:maxUploadFailureDetails], "; ") +
		fmt.Sprintf(" (+%d more)", len(paths)-maxUploadFailureDetails)
}

// rewritePathsForVSS rewrites source paths to use VSS shadow copy device paths.
// e.g., "C:\\Users\\data" with shadow "C:" -> "\\\\?\\GLOBALROOT\\...\\Users\\data"
//
// NOTE: as of Wave 1 of the D15 bare-metal-recovery contract, the caller
// (RunBackupContext) never appends the system-state staging dir into
// backupPaths anymore — it is published separately (see
// snapshot.go's publishSystemState) — so stagingIdx is always noStagingIdx in
// production today. The parameter and the exclusion logic below are kept
// (rather than removed) because this function's own tests exercise it
// directly, and because a future caller that DOES need to walk a directory
// alongside VSS-rewritten paths can still opt in without re-deriving this.
//
// stagingIdx (noStagingIdx when the run has none) is the index of the
// system-state staging directory, which is excluded from the rewrite. It is
// created by collectSystemState AFTER the shadow copy was taken, so it does
// not exist inside that point-in-time image — but %TEMP% normally sits on C:,
// normally one of the shadowed backup volumes, so rewriting it would map it
// onto a snapshot path that is simply absent. The walk then finds nothing,
// markSystemStateFiles matches zero files, and a run that also has configured
// file paths still reports success with SystemStateManifest set: silent,
// partial data loss (#3026). (A system-state-ONLY run trips the len(files)==0
// hard-failure guard instead, so it fails loudly rather than silently.) The
// live volume is the only place those artifacts exist, so that is where the
// path must keep pointing.
//
// Reachable whenever VSS and system-state collection are both on for the same
// run — an agent.yaml enabling backup_vss_enabled and
// backup_system_state_enabled, or a system_image run with an explicit vss
// override. Server-dispatched system_image runs default VSS off (defaultVSS in
// cmd/breeze-backup/exec_backup.go), so this is opt-in rather than universal.
//
// The second return value holds the indices of paths left pointing at the live
// volume — those that found no shadow root, plus stagingIdx when it is in
// range. The no-shadow-root fallback is deliberate — a volume whose snapshot
// failed is still worth a best-effort read — but it is also indistinguishable,
// from the walk onward, from a successful VSS backup. It is how a shadowPaths key-format change would
// silently reintroduce #2999, so the caller reports it rather than letting it
// pass unnoticed. Indices, not paths, so the caller can tell an unshadowed user
// volume (worth a warning) apart from the staging dir it wrote itself (never
// worth one) — see reportableLiveReads.
func rewritePathsForVSS(paths []string, shadowPaths map[string]string, stagingIdx int) ([]string, []int) {
	rewritten := make([]string, len(paths))
	var unmapped []int
	for i, p := range paths {
		vol := volumeName(p)
		shadow, ok := shadowRootForVolume(shadowPaths, vol)
		// A drive-relative path (`C:foo`, relative to C:'s current
		// directory) has no separator after the volume; appending it to the
		// device root would name a different device. Leave it live and
		// reported, like any other path with no shadow root.
		if rest := p[len(vol):]; rest != "" && rest[0] != '\\' && rest[0] != '/' {
			ok = false
		}
		if !ok || i == stagingIdx {
			rewritten[i] = p // fallback: use original path
			unmapped = append(unmapped, i)
			continue
		}
		rewritten[i] = shadow + p[len(vol):]
	}
	return rewritten, unmapped
}

// originalPathsForVSS sets backupFile.originalPath for every file whose
// sourcePath was rewritten to a VSS shadow-copy device path by
// rewritePathsForVSS, by inverting shadowPaths (volume -> shadow root) into
// shadow root -> volume and substituting the matching prefix back. Files
// whose sourcePath doesn't start with any known shadow root are left with
// an empty originalPath — rewritePathsForVSS's own fallback means their
// sourcePath was never rewritten in the first place, so it's already
// stable and originalPath would be redundant.
//
// A no-op (files left untouched) when shadowPaths is empty, i.e. VSS is
// off — the normal case and the only one on non-Windows.
func originalPathsForVSS(files []backupFile, shadowPaths map[string]string) {
	if len(shadowPaths) == 0 {
		return
	}
	for i := range files {
		if live, matched := mappedPathForVSS(files[i].sourcePath, shadowPaths); matched {
			files[i].originalPath = live
		}
	}
}
