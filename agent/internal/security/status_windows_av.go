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
// ErrNotSupported (Windows Server, no Security Center) is skipped silently and
// Defender is the only source (#10907). Any other error, including an answer
// that listed no product (errWSCNoProducts), leaves Security Center unknown
// (tally.wscUnknown) and is reported as a collection warning.
func applyWSCSource(status *SecurityStatus, tally *avTally, products []AVProduct, err error) {
	if err != nil {
		if !errors.Is(err, ErrNotSupported) {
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
		tally.activeDefender = new(defender.RealTimeProtection)
	} else if tally.wscUnknown {
		log.Debug("Security Center gave no usable answer and Microsoft Defender is not the active antivirus; real-time protection is unknown",
			"amRunningMode", defender.RunningMode)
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
// Defender's own on/off only when the Defender probe succeeded and reported
// AMRunningMode Normal (activeDefender), and unknown (nil) otherwise. In every
// other case it is avRealTimeProtectionState.
func (t *avTally) realTimeProtection() *bool {
	if t.wscUnknown {
		return t.activeDefender
	}
	return avRealTimeProtectionState(t.realTime, t.collected, t.failed)
}
