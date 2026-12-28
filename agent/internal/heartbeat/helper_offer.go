package heartbeat

import (
	"strings"
	"sync"
)

// helperOfferSink is the part of *helper.Manager that consumes the heartbeat's
// helper version offer.
type helperOfferSink interface {
	// DowngradeFloorVersion, not InstalledVersion: after the install is
	// deleted the heartbeat reports no helper version (#13141), but the
	// downgrade guard keeps the last known version as its floor.
	DowngradeFloorVersion() string
	IsInstalled() bool
	CheckUpdate(targetVersion string)
	WithdrawOffer()
}

// applyHelperOffer hands the heartbeat's helperUpgradeTo to the helper manager.
//
// An empty offer is a withdrawal (#6927): the server sends helperUpgradeTo on
// every heartbeat while it wants a helper installed or updated, and stops when
// it has no helper build for the device or no longer wants the change. Without
// the withdrawal a stale pending version kept driving download + msiexec every
// heartbeat (download info 404 after the helper row was deleted).
func applyHelperOffer(mgr helperOfferSink, target string) {
	if target == "" {
		unreadableHelperVersion.clear()
		mgr.WithdrawOffer()
		return
	}
	installedHelper := mgr.DowngradeFloorVersion()
	installedOnDisk := mgr.IsInstalled()
	unreadable := installedOnDisk && strings.TrimSpace(installedHelper) == ""
	if !unreadable {
		unreadableHelperVersion.clear()
	}
	if allowed, reason := helperUpgradeAllowed(target, installedHelper, installedOnDisk); !allowed {
		if unreadable {
			// Still refused, but nothing says that this is a downgrade: say it
			// once per target, not as a security refusal on every heartbeat
			// (#14383).
			if unreadableHelperVersion.first(target) {
				log.Warn("helper update skipped: the version of the installed helper cannot be read",
					"targetVersion", target, "reason", reason)
			}
			return
		}
		// SECURITY: never auto-downgrade the helper. The signed manifest
		// only binds manifest.Release == requested version, so a
		// compromised/MITM'd control plane could replay an older,
		// validly-signed, known-vulnerable helper release.
		log.Error("SECURITY: refusing server-directed helper update",
			"installedVersion", installedHelper,
			"installedOnDisk", installedOnDisk,
			"targetVersion", target,
			"reason", reason)
		return
	}
	mgr.CheckUpdate(target)
}

// offerNotice remembers the target it was last given for. Heartbeat answers
// are handled one at a time per agent; the lock is for tests.
type offerNotice struct {
	mu     sync.Mutex
	target string
}

var unreadableHelperVersion offerNotice

func (n *offerNotice) first(target string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.target == target {
		return false
	}
	n.target = target
	return true
}

func (n *offerNotice) clear() {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.target = ""
}
