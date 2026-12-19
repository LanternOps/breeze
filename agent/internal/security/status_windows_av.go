package security

import (
	"errors"
	"strings"
)

// Windows AV sources for CollectStatus: Security Center (root/SecurityCenter2)
// and the Microsoft Defender probe. Platform-neutral so the merge is tested on
// every OS; CollectStatus calls these with the real probe results.

// applyWSCSource merges the Security Center product list into status.
//
// A query that failed or listed no product leaves Security Center unknown
// (tally.wscUnknown). An empty list is not a collection error, so it is not
// added to tally.errs; it is only logged at debug level.
func applyWSCSource(status *SecurityStatus, tally *avTally, products []AVProduct, err error) {
	if err != nil {
		switch {
		case errors.Is(err, ErrNotSupported):
			// Windows Server: no Security Center, Defender alone (#10907).
		case errors.Is(err, errWSCNoProducts):
			tally.wscUnknown = true
			log.Debug("Windows Security Center listed no antivirus product; real-time protection is unknown unless Defender is the active antivirus")
		default:
			tally.wscUnknown = true
			tally.errs = append(tally.errs, err)
			tally.failed = true
		}
		return
	}
	tally.collected = true
	status.WindowsSecurityCenterAvailable = true
	status.AVProducts = products
	if primary, identified := resolveWSCPrimary(products); primary.Provider != "" {
		status.Provider = primary.Provider
		tally.realTime = primary.RealTimeProtection
		status.DefinitionsUpdatedAt = primary.Timestamp
		tally.providerIdentified = identified
	}
}

// applyDefenderSource merges the Microsoft Defender probe into status. On
// Windows Server it is the only AV source (#10907).
func applyDefenderSource(status *SecurityStatus, tally *avTally, defender DefenderStatus, err error) {
	if err != nil {
		if !errors.Is(err, ErrNotSupported) {
			tally.errs = append(tally.errs, err)
			tally.failed = true
		}
		return
	}
	tally.collected = true
	if defenderIsActiveAntivirus(defender) {
		tally.activeDefender = boolPtr(defender.RealTimeProtection)
	}
	if defenderOwnsProvider(tally.providerIdentified, tally.realTime, defender.RealTimeProtection) {
		status.Provider = "windows_defender"
	}
	if status.ProviderVersion == "" {
		status.ProviderVersion = defender.ProviderVersion
	}
	if defender.RealTimeProtection {
		tally.realTime = true
	}
	applyDefenderDefinitions(status, defender)
	status.LastScanAt = latestScanTime(defender)
	if defender.LastFullScan != "" {
		status.LastScanType = "full"
	} else if defender.LastQuickScan != "" {
		status.LastScanType = "quick"
	}
}

// defenderIsActiveAntivirus reports whether Microsoft Defender is the
// device's active antivirus (AMRunningMode "Normal"). In passive, SxS passive
// or EDR block mode another product does real-time protection and Defender's
// own RealTimeProtectionEnabled is false by design. An empty or unrecognised
// mode is not treated as active.
func defenderIsActiveAntivirus(defender DefenderStatus) bool {
	switch strings.ToLower(strings.TrimSpace(defender.RunningMode)) {
	case "normal", "normal mode":
		return true
	default:
		return false
	}
}

// realTimeProtection is the reading CollectStatus reports.
//
// When Security Center applies but gave no usable answer, the accumulated
// value is not trusted: on a device whose third-party antivirus has put
// Defender in passive mode, Defender's "off" is the only reading left and is
// not evidence that the device is unprotected (#14481). The reading is then
// Defender's own only when Defender is the active antivirus, and unknown
// (nil) otherwise. In every other case it is avRealTimeProtectionState.
func (t *avTally) realTimeProtection() *bool {
	if t.wscUnknown {
		return t.activeDefender
	}
	return avRealTimeProtectionState(t.realTime, t.collected, t.failed)
}
