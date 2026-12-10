package rollback

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"time"
)

type Engine struct {
	store *Store
	env   Environment
	mu    sync.Mutex
}

func NewEngine(store *Store, env Environment) *Engine {
	if env.Now == nil {
		env.Now = time.Now
	}
	return &Engine{store: store, env: env}
}

// validate admits a new directive: it must be signed for this device and
// runtime, bound to the running version and not expired.
func (e *Engine) validate(d Directive) (string, error) {
	digest, err := e.verifySigned(d)
	if err != nil {
		return "", err
	}
	if d.CurrentVersion != e.env.CurrentVersion {
		return "", fmt.Errorf("rollback runtime binding mismatch")
	}
	expires, _ := time.Parse("2006-01-02T15:04:05Z", d.ExpiresAt)
	if !expires.After(e.env.Now()) {
		return "", fmt.Errorf("rollback directive expired")
	}
	return digest, nil
}

// verifySigned checks everything about a directive that stays true for its
// whole life: its signature, the device, org, platform and architecture it
// was signed for, and its artifact bindings. It returns the digest of the
// signed bytes. Reconciliation re-checks a recorded directive with it; the
// running version and the expiry are not re-checked there, since a restart
// after the swap runs the target version and may come after the expiry.
func (e *Engine) verifySigned(d Directive) (string, error) {
	payload, err := CanonicalBytes(d)
	if err != nil {
		return "", err
	}
	if d.RollbackID == "" || d.DeviceID != e.env.DeviceID || d.OrgID != e.env.OrgID {
		return "", fmt.Errorf("rollback identity mismatch")
	}
	platform := e.env.Platform
	if platform == "" {
		platform = runtime.GOOS
		if platform == "darwin" {
			platform = "macos"
		}
	}
	arch := e.env.Architecture
	if arch == "" {
		arch = runtime.GOARCH
	}
	if d.Platform != platform || d.Architecture != arch {
		return "", fmt.Errorf("rollback runtime binding mismatch")
	}
	if len(d.Artifacts) == 0 || len(d.ComponentVersions) != len(d.Artifacts) {
		return "", fmt.Errorf("rollback component set mismatch")
	}
	seen := map[Component]struct{}{}
	for _, artifact := range d.Artifacts {
		binding, ok := d.ComponentVersions[string(artifact.Component)]
		if !ok || binding.Current != artifact.CurrentVersion || binding.Target != artifact.TargetVersion || artifact.TargetVersion != d.TargetVersion {
			return "", fmt.Errorf("rollback artifact binding mismatch")
		}
		if _, ok := seen[artifact.Component]; ok {
			return "", fmt.Errorf("duplicate rollback component")
		}
		seen[artifact.Component] = struct{}{}
		if len(artifact.SHA256) != 64 || artifact.Size <= 0 || strings.TrimSpace(artifact.DownloadURL) == "" {
			return "", fmt.Errorf("invalid rollback artifact")
		}
		if _, err := hex.DecodeString(artifact.SHA256); err != nil {
			return "", fmt.Errorf("invalid rollback artifact checksum")
		}
	}
	signature, err := base64.StdEncoding.DecodeString(d.DirectiveSignature)
	if err != nil || len(signature) != 64 {
		return "", fmt.Errorf("invalid rollback directive signature encoding")
	}
	if e.env.VerifySignature == nil {
		return "", fmt.Errorf("rollback signature verifier unavailable")
	}
	if err := e.env.VerifySignature(d.DirectiveSigningKeyID, payload, signature); err != nil {
		return "", fmt.Errorf("verify rollback directive: %w", err)
	}
	return digestHex(payload), nil
}

func observationComponentVersions(d Directive, phase, prior Phase) map[string]string {
	useTarget := phase == PhaseSwapped || phase == PhaseRestartRequested || phase == PhaseHealthy
	if phase == PhaseFailed {
		useTarget = prior == PhaseSwapped || prior == PhaseRestartRequested || prior == PhaseHealthy
	}
	versions := make(map[string]string, len(d.ComponentVersions))
	for component, binding := range d.ComponentVersions {
		if useTarget {
			versions[component] = binding.Target
		} else {
			versions[component] = binding.Current
		}
	}
	return versions
}

func observation(d Directive, phase, prior Phase, now time.Time, failure string) Observation {
	sum := sha256.Sum256([]byte(d.RollbackID + "\x00" + string(phase) + "\x00" + now.UTC().Format(time.RFC3339Nano) + "\x00" + failure))
	return Observation{SchemaVersion: 1, ObservationID: hex.EncodeToString(sum[:]), RollbackID: d.RollbackID, DeviceID: d.DeviceID, Phase: phase, CurrentVersion: d.CurrentVersion, ComponentVersions: observationComponentVersions(d, phase, prior), ObservedAt: now.UTC(), ErrorCode: failure}
}

func (e *Engine) transition(state *stateFile, rec *record, phase Phase, failure string) error {
	prior := rec.Phase
	rec.Phase = phase
	rec.Observation = observation(rec.Directive, phase, prior, e.env.Now(), failure)
	state.Active = rec
	state.Pending = append(state.Pending, rec.Observation)
	terminal := phase == PhaseHealthy || phase == PhaseFailed || phase == PhaseRecovered
	if terminal {
		state.Tombstones[rec.Directive.RollbackID] = *rec
		state.Active = nil
	}
	if err := e.store.saveLocked(*state); err != nil {
		return err
	}
	if terminal {
		// The rollback has ended: its note goes with it. If the removal
		// fails, the next start removes a note left without an active record.
		_ = e.store.clearBegunLocked()
	}
	return nil
}

// errFolderNotRepaired is returned by every engine call that reads or writes
// rollback files in a start where the repair of the data folder did not
// complete (Environment.FolderRepaired).
var errFolderNotRepaired = errors.New("the repair of the agent data folder did not complete in this start")

func (e *Engine) folderUnrepaired() bool {
	return e.env.FolderRepaired != nil && !e.env.FolderRepaired()
}

func (e *Engine) Execute(ctx context.Context, d Directive) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	if e.folderUnrepaired() {
		return fmt.Errorf("rollback not begun: %w", errFolderNotRepaired)
	}
	digest, err := e.validate(d)
	if err != nil {
		return err
	}
	state, err := e.store.loadLocked()
	if err != nil {
		return err
	}
	if prior, ok := state.Tombstones[d.RollbackID]; ok {
		if prior.Digest != digest {
			return fmt.Errorf("rollback id replayed with changed content")
		}
		return nil
	}
	if state.Active != nil {
		if state.Active.Directive.RollbackID != d.RollbackID {
			return fmt.Errorf("another rollback is active")
		}
		if state.Active.Digest != digest {
			return fmt.Errorf("rollback id replayed with changed content")
		}
		return nil
	}
	rec := &record{Digest: digest, Directive: d}
	// Note the directive before its first state record, so every active
	// record the agent writes has a note naming it (checkBegunLocked).
	if err := e.store.writeBegunLocked(d.RollbackID, digest); err != nil {
		return err
	}
	if err := e.transition(&state, rec, PhaseReceived, ""); err != nil {
		return err
	}
	if e.env.Backend == nil {
		_ = e.transition(&state, rec, PhaseFailed, "backend_unavailable")
		return fmt.Errorf("rollback backend unavailable")
	}
	if err := e.env.Backend.Prepare(ctx, d); err != nil {
		_ = e.transition(&state, rec, PhaseFailed, "prepare_failed")
		return err
	}
	for _, phase := range []Phase{PhaseDownloaded, PhaseVerified, PhaseStaged} {
		if err := e.transition(&state, rec, phase, ""); err != nil {
			return err
		}
	}
	if err := e.env.Backend.Swap(ctx, d); err != nil {
		if recoverErr := e.env.Backend.Recover(ctx, d); recoverErr == nil {
			_ = e.transition(&state, rec, PhaseRecovered, "swap_failed")
		} else {
			_ = e.transition(&state, rec, PhaseFailed, "swap_and_recovery_failed")
		}
		return err
	}
	if err := e.transition(&state, rec, PhaseSwapped, ""); err != nil {
		return err
	}
	if err := e.transition(&state, rec, PhaseRestartRequested, ""); err != nil {
		return err
	}
	if err := e.env.Backend.Restart(ctx, d); err != nil {
		if recoverErr := e.env.Backend.Recover(ctx, d); recoverErr == nil {
			_ = e.transition(&state, rec, PhaseRecovered, "restart_failed")
		} else {
			_ = e.transition(&state, rec, PhaseFailed, "restart_and_recovery_failed")
		}
		return err
	}
	return nil
}

func (e *Engine) Reconcile(ctx context.Context) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	if e.folderUnrepaired() {
		// The files below may still carry access another account had before
		// the repair: read, recover and set aside nothing this start.
		return errors.New("rollback recovery deferred: the repair of the agent data folder did not complete in this start; an active rollback stays active until a start where it does")
	}
	state, err := e.store.loadLocked()
	if errors.Is(err, errStateRefused) {
		// Not the agent's own file, or not readable as its state: set aside
		// so it neither acts nor holds every later update.
		return e.setAsideUnverified(ctx, err, nil)
	}
	if err != nil {
		return err
	}
	if state.Active == nil {
		// A note left without an active record (stopped between the two
		// writes) must not pair with a record that appears later.
		_ = e.store.clearBegunLocked()
		return nil
	}
	rec := state.Active
	// Act only on a record written for a directive this agent verified (its
	// signature, device binding and digest are checked again here) and that
	// this agent noted beginning.
	if err := e.verifyRecord(*rec); err != nil {
		return e.setAsideUnverified(ctx, err, &state)
	}
	if err := e.store.checkBegunLocked(*rec); err != nil {
		if !errors.Is(err, errBegunRefused) {
			// The note exists but cannot be read in this start: leave the
			// record active for a start that can read it.
			return err
		}
		if errors.Is(err, errBegunMissing) {
			// The record verifies but no note exists: an agent version that
			// wrote no note began it. It is not acted on, but it ends here,
			// with a failed outcome to send and a record that stops the same
			// directive from running again.
			ended := *rec
			prior := ended.Phase
			ended.Phase = PhaseFailed
			ended.Observation = observation(ended.Directive, PhaseFailed, prior, e.env.Now(), "set_aside_without_begun_note")
			state.Tombstones[ended.Directive.RollbackID] = ended
			state.Pending = append(state.Pending, ended.Observation)
		}
		return e.setAsideUnverified(ctx, err, &state)
	}
	if rec.Phase == PhaseStaged {
		if err := e.env.Backend.Recover(ctx, rec.Directive); err != nil {
			_ = e.transition(&state, rec, PhaseFailed, recoveryFailureCode(err, "interrupted_swap_recovery_failed"))
			return err
		}
		return e.transition(&state, rec, PhaseRecovered, "interrupted_swap")
	}
	if rec.Phase != PhaseSwapped && rec.Phase != PhaseRestartRequested {
		return e.transition(&state, rec, PhaseFailed, "interrupted_before_swap")
	}
	healthy, healthErr := e.env.Backend.Healthy(ctx, rec.Directive)
	if healthErr == nil && healthy {
		if err := e.env.Backend.Finalize(ctx, rec.Directive); err != nil {
			if errors.Is(err, ErrRecoveryMaterialRejected) {
				// The journal was set aside. A record left active here would
				// block every later update.
				_ = e.transition(&state, rec, PhaseFailed, "recovery_files_rejected")
			}
			return err
		}
		return e.transition(&state, rec, PhaseHealthy, "")
	}
	if err := e.env.Backend.Recover(ctx, rec.Directive); err != nil {
		_ = e.transition(&state, rec, PhaseFailed, recoveryFailureCode(err, "health_and_recovery_failed"))
		return err
	}
	// Persist terminal recovery before requesting the second restart: on
	// Windows the detached service restart may stop this process immediately.
	// The next process then boots the restored old set without re-entering a
	// recovery loop.
	if err := e.transition(&state, rec, PhaseRecovered, "health_failed"); err != nil {
		return err
	}
	if err := e.env.Backend.Restart(ctx, rec.Directive); err != nil {
		_ = e.transition(&state, rec, PhaseFailed, "recovery_restart_failed")
		return err
	}
	return nil
}

// verifyRecord re-checks a recorded directive: it must verify as it did on
// receipt (verifySigned) and match the digest stored with it.
func (e *Engine) verifyRecord(rec record) error {
	digest, err := e.verifySigned(rec.Directive)
	if err != nil {
		return err
	}
	if digest != rec.Digest {
		return fmt.Errorf("rollback state digest does not match its directive")
	}
	return nil
}

// setAsideUnverified handles a state record that does not verify. Nothing in
// it or in the backend's recovery files is acted on: both are moved aside for
// review, and the returned error says so once for the caller to log. The
// agent goes on starting with no active rollback.
//
// kept is the state read from a file that is the agent's own and parses
// (nil when the file itself was refused or unreadable). Only its active
// record is refused: the outcomes of earlier rollbacks still to be sent and
// the record of rollbacks already done, which stops a re-sent directive, are
// written back to a new state file without the refused record.
func (e *Engine) setAsideUnverified(ctx context.Context, cause error, kept *stateFile) error {
	var moved string
	var err error
	if kept != nil && (len(kept.Tombstones) > 0 || len(kept.Pending) > 0) {
		moved, err = e.store.setAsideKeepingLocked(stateFile{SchemaVersion: 1, Tombstones: kept.Tombstones, Pending: kept.Pending})
	} else {
		moved, err = e.store.setAsideLocked()
	}
	if err != nil && moved == "" {
		return fmt.Errorf("rollback state record does not verify (%v) and could not be set aside: %w", cause, err)
	}
	// moved with an error: the kept state replaced the refused one but its
	// folder could not be synced. The refused record is no longer the state,
	// so its note and recovery files are set aside too, and the error is
	// still reported.
	syncErr := err
	if err := e.store.setAsideBegunLocked(); err != nil {
		return fmt.Errorf("rollback state record does not verify (%v); it was set aside to %s, but the note of the begun rollback could not be: %w", cause, moved, err)
	}
	if e.env.Backend != nil {
		if err := e.env.Backend.SetAside(ctx); err != nil {
			return fmt.Errorf("rollback state record does not verify (%v); it was set aside to %s, but its recovery files could not be: %w", cause, moved, err)
		}
	}
	if syncErr != nil {
		return fmt.Errorf("rollback state record does not verify (%v); nothing was recovered, and the record and its recovery files were set aside (record kept at %s), but the state folder could not be synced: %w", cause, moved, syncErr)
	}
	return fmt.Errorf("rollback state record does not verify (%v); nothing was recovered, and the record and its recovery files were set aside (record kept at %s)", cause, moved)
}

func recoveryFailureCode(err error, fallback string) string {
	if errors.Is(err, ErrRecoveryMaterialRejected) {
		return "recovery_files_rejected"
	}
	return fallback
}

func (e *Engine) PendingObservation() (*Observation, error) {
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	if e.folderUnrepaired() {
		// Nothing is read or sent this start; Reconcile reported why.
		return nil, nil
	}
	state, err := e.store.loadLocked()
	if err != nil || len(state.Pending) == 0 {
		return nil, err
	}
	copy := state.Pending[0]
	return &copy, nil
}

// Active fails closed on unreadable durable state so ordinary component
// updates cannot race a rollback whose state file cannot be inspected. In a
// start where the data folder repair did not complete nothing in the folder
// is trusted, not even whether a state file exists: it reports true.
func (e *Engine) Active() bool {
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	if e.folderUnrepaired() {
		return true
	}
	state, err := e.store.loadLocked()
	return err != nil || state.Active != nil
}

func (e *Engine) Acknowledge(id string) error {
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	if e.folderUnrepaired() {
		return fmt.Errorf("rollback outcome not acknowledged: %w", errFolderNotRepaired)
	}
	state, err := e.store.loadLocked()
	if err != nil {
		return err
	}
	for index := range state.Pending {
		if state.Pending[index].ObservationID != id {
			continue
		}
		state.Pending = append(state.Pending[:index], state.Pending[index+1:]...)
		return e.store.saveLocked(state)
	}
	return nil
}
