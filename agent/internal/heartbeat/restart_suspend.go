package heartbeat

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/bitlockerwmi"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/isolation"
	"github.com/breeze-rmm/agent/internal/oemupdates"
	"github.com/breeze-rmm/agent/internal/oemupdates/bitlockerguard"
	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/restartsuspend"
	"github.com/breeze-rmm/agent/internal/safemode"
)

// #12321 — suspending BitLocker before a restart Breeze sends.

// restartSuspendTick is how often the switch-back check looks at the record.
// Without a record it is one small file read.
const restartSuspendTick = 5 * time.Minute

// restartBitLockerEventBatch bounds the events one heartbeat carries.
const restartBitLockerEventBatch = 20

// restartSuspendBeforeUninstallFn is a seam for the uninstall tests.
var restartSuspendBeforeUninstallFn = func(ctx context.Context) error {
	return restartsuspend.Default().BeforeUninstall(ctx)
}

// wireRestartSuspend installs the production guard. Windows only: elsewhere
// the server never asks, and an unwired guard refuses if it ever did.
func wireRestartSuspend() {
	if oemGOOS != "windows" {
		return
	}
	restartsuspend.SetDefault(restartsuspend.New(restartsuspend.Deps{
		Volume:  bitlockerwmi.New(),
		Store:   oemupdates.NewDirStore(filepath.Join(config.GetDataDir(), "restartsuspend")),
		Now:     time.Now,
		BootSeq: func() (uint64, bool) { return parseBootSeq(isolation.SystemClock().BootID()) },
		RebootPending: func() (bool, error) {
			_, reasons := patching.DetectPendingReboot()
			return restartStillPending(reasons), nil
		},
		// An unreadable firmware-guard record is an error here, not "not held":
		// the restart step refuses on it.
		GuardHeld:  func() (bool, error) { return bitlockerguard.Held(oemupdates.ProductionGuardDeps()) },
		InSafeMode: safemode.IsSafeMode,
		NewID:      newRestartSuspendID,
		// Set by self_uninstall before its switch-back, cleared if the
		// hand-off fails and the agent stays.
		Uninstalling: selfUninstallInProgress.Load,
	}))
}

// restartStillPending decides whether an update still needs a restart before
// BitLocker is switched back on. Only Windows Update and component servicing
// count: PendingFileRenameOperations stays set for good on many PCs (antivirus,
// updaters) and would keep the drive suspended for the full 24 hours.
func restartStillPending(reasons []string) bool {
	for _, r := range reasons {
		switch r {
		case "Windows Update requires reboot", "Component servicing reboot pending":
			return true
		}
	}
	return false
}

// parseBootSeq reads Windows' boot counter from the isolation clock's boot id.
// Only the registry BootId ("windows:<n>") counts boots; a boot-time or
// per-process fallback cannot, and reports false.
func parseBootSeq(id string) (uint64, bool) {
	rest, ok := strings.CutPrefix(id, "windows:")
	if !ok {
		return 0, false
	}
	n, err := strconv.ParseUint(rest, 10, 64)
	if err != nil {
		return 0, false
	}
	return n, true
}

func newRestartSuspendID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// crypto/rand does not fail on supported platforms; a time-based id
		// still keeps events apart if it ever did.
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(b[:])
}

// watchRestartSuspend runs the switch-back check at start and on a timer for
// as long as the agent runs.
func (h *Heartbeat) watchRestartSuspend() {
	if oemGOOS != "windows" {
		return
	}
	ctx, cancel := h.oemRunContext()
	defer cancel()
	ticker := time.NewTicker(restartSuspendTick)
	defer ticker.Stop()
	runRestartSuspendWatch(ctx, restartsuspend.Default(), ticker.C)
}

type restartSuspendChecker interface {
	Check(ctx context.Context)
}

func runRestartSuspendWatch(ctx context.Context, g restartSuspendChecker, tick <-chan time.Time) {
	g.Check(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick:
			g.Check(ctx)
		}
	}
}

// restartBitLockerEvents is what the next heartbeat carries: the oldest
// unacknowledged events, or nil.
func restartBitLockerEvents() []restartsuspend.Event {
	evs := restartsuspend.Default().PendingEvents(restartBitLockerEventBatch)
	if len(evs) == 0 {
		return nil
	}
	return evs
}

// applyRestartBitLockerAck deletes the events the server recorded.
func applyRestartBitLockerAck(resp *HeartbeatResponse) {
	if resp == nil || len(resp.AcknowledgedRestartBitLockerEventIDs) == 0 {
		return
	}
	restartsuspend.Default().Acknowledge(resp.AcknowledgedRestartBitLockerEventIDs)
}
