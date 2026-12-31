//go:build windows

package patching

import (
	"context"
	"fmt"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"

	"github.com/breeze-rmm/agent/internal/config"
)

// `var log` moved to the untagged log.go in #3197 — reboot_manager.go is
// untagged and needs it on every platform.

// WUA OperationResultCode constants
const (
	wuaResultNotStarted      = 0
	wuaResultInProgress      = 1
	wuaResultSucceeded       = 2
	wuaResultSucceededReboot = 3
	wuaResultFailed          = 4
	wuaResultAborted         = 5
)

// maxWUAHistoryEntries bounds how many Windows Update history entries one
// installed-inventory pass reads, from index 0. WUA is understood to list the
// most recent entry first; this is not checked here, and dates are compared
// rather than taken in order. The cap counts every operation (definition
// updates, failures, uninstalls), so an update installed long ago can fall
// outside it and keep an unknown date.
const maxWUAHistoryEntries = 1000

// maxWUASearchWarnings bounds how many warnings of one search are read.
const maxWUASearchWarnings = 20

// WindowsUpdateProvider integrates with Windows Update.
type WindowsUpdateProvider struct {
	cfg *config.Config
	// featurePolicy is the ring's Windows feature-release decision, pushed by
	// the heartbeat (SetFeatureUpdatePolicy) and read by every scan. Atomic
	// because scans run on their own goroutine. Starts as block
	// (DefaultFeatureUpdatePolicy) until the server has said otherwise.
	featurePolicy atomic.Pointer[FeatureUpdatePolicy]
	// autoAcceptTerms is the patch policy's decision, pushed by the heartbeat
	// (SetAutoAcceptLicenseTerms) and read by every install. False until the
	// server has said otherwise.
	autoAcceptTerms atomic.Bool
}

// NewWindowsUpdateProvider creates a new WindowsUpdateProvider.
func NewWindowsUpdateProvider(cfg *config.Config) *WindowsUpdateProvider {
	w := &WindowsUpdateProvider{cfg: cfg}
	initial := DefaultFeatureUpdatePolicy()
	w.featurePolicy.Store(&initial)
	return w
}

var _ FeatureUpdatePolicySetter = (*WindowsUpdateProvider)(nil)
var _ LicenseTermsSetter = (*WindowsUpdateProvider)(nil)

// SetFeatureUpdatePolicy replaces the feature-release filter for later scans.
func (w *WindowsUpdateProvider) SetFeatureUpdatePolicy(policy FeatureUpdatePolicy) {
	w.featurePolicy.Store(&policy)
}

// currentFeatureUpdatePolicy is the policy scans filter with; block when the
// provider was built without the constructor (tests, zero value).
func (w *WindowsUpdateProvider) currentFeatureUpdatePolicy() FeatureUpdatePolicy {
	if p := w.featurePolicy.Load(); p != nil {
		return *p
	}
	return DefaultFeatureUpdatePolicy()
}

// SetAutoAcceptLicenseTerms replaces the policy's decision for later installs
// and downloads.
func (w *WindowsUpdateProvider) SetAutoAcceptLicenseTerms(accept bool) {
	w.autoAcceptTerms.Store(accept)
}

// autoAcceptsLicenseTerms: the policy or the local patch_auto_accept_eula says
// so. The file stays an "on" of its own, because the policy is off by default
// and must not stop the updates of a device that already relies on the file.
func (w *WindowsUpdateProvider) autoAcceptsLicenseTerms() bool {
	return w.autoAcceptTerms.Load() || (w.cfg != nil && w.cfg.PatchAutoAcceptEula)
}

// ID returns the provider identifier.
func (w *WindowsUpdateProvider) ID() string {
	return "windows-update"
}

// Name returns the human-readable provider name.
func (w *WindowsUpdateProvider) Name() string {
	return "Windows Update"
}

// Scan returns available Windows Updates. A search that WUA did not confirm as
// complete returns what it found with a *ScanDegradedError
// (wuaSearchResult.pending).
func (w *WindowsUpdateProvider) Scan() ([]AvailablePatch, error) {
	var found wuaSearchResult
	err := w.withSession(func(session *ole.IDispatch) error {
		var err error
		found, err = w.searchUpdates(session, "IsInstalled=0", false)
		return err
	})
	if err != nil {
		return nil, err
	}
	return found.pending()
}

// Without this the manager would silently fall back to calling the #4609
// checkpoint hook before Install, i.e. before the skip check and download.
var _ HookedInstaller = (*WindowsUpdateProvider)(nil)

// Install installs a Windows Update by update ID.
func (w *WindowsUpdateProvider) Install(patchID string) (InstallResult, error) {
	return w.InstallWithHook(patchID, nil)
}

// InstallWithHook is Install calling before (when non-nil) at the true
// mutation boundary: after the "no longer offered / already installed" skip
// and the download, immediately before the installer is created. It is never
// called for a skipped update.
func (w *WindowsUpdateProvider) InstallWithHook(patchID string, before BeforeInstallFunc) (InstallResult, error) {
	var result InstallResult
	result.PatchID = patchID

	err := w.withSession(func(session *ole.IDispatch) error {
		update, err := w.findUpdate(session, "IsInstalled=0", patchID)
		if isUpdateNotFound(err) {
			// The update was in the scan set but this fresh search no longer
			// offers it: installed meanwhile, or superseded/expired (Defender
			// definitions, KB2267602). Skipped, not failed (#6910).
			alreadyInstalled := false
			installed, instErr := w.findUpdate(session, "IsInstalled=1", patchID)
			if instErr == nil && installed != nil {
				installed.Release()
				alreadyInstalled = true
			} else if instErr != nil && !isUpdateNotFound(instErr) {
				log.Warn("installed-update lookup failed; reporting as not offered", "patchId", patchID, "error", instErr)
			}
			result = notOfferedInstallResult(patchID, alreadyInstalled)
			log.Info("update no longer offered at install time; skipping",
				"patchId", patchID, "reason", result.SkipReason)
			return nil
		}
		if err != nil {
			return err
		}
		defer update.Release()

		// Before the download: Windows would refuse the install anyway.
		if err := w.ensureLicenseTerms(update); err != nil {
			return err
		}

		// Retrieve title early for logging
		title, _ := w.getStringProperty(update, "Title")

		// Auto-download if not already downloaded
		isDownloaded, _ := w.getBoolProperty(update, "IsDownloaded")
		if !isDownloaded {
			log.Info("update not downloaded, downloading first", "patchId", patchID, "title", title)
			if dlErr := w.downloadUpdate(session, update); dlErr != nil {
				return fmt.Errorf("pre-install download failed: %w", dlErr)
			}
		}

		// #4609 W07: the install_patches handler's before-mutation hook runs
		// HERE — the spot the old per-update restore point used — and takes
		// at most ONE checkpoint per command (heartbeat.handleInstallPatches).
		// The category lets it skip definitions updates as the old code did.
		if before != nil {
			before(w.mapCategory(update))
		}

		installer, err := w.createInstaller(session, update)
		if err != nil {
			return err
		}
		defer installer.Release()

		installResultVar, err := w.callWithRetry("Install", func() (*ole.VARIANT, error) {
			return oleutil.CallMethod(installer, "Install")
		})
		if err != nil {
			return fmt.Errorf("install failed: %w", err)
		}

		installResult := installResultVar.ToIDispatch()
		if installResult == nil {
			return fmt.Errorf("install failed: missing result")
		}
		defer installResult.Release()

		rebootRequired, _ := w.getBoolProperty(installResult, "RebootRequired")
		result.RebootRequired = rebootRequired

		resultCode, _ := w.getIntProperty(installResult, "ResultCode")
		result.ResultCode = resultCode

		// Capture per-update HResult
		updateResultVar, urErr := oleutil.CallMethod(installResult, "GetUpdateResult", 0)
		if urErr == nil {
			updateResult := updateResultVar.ToIDispatch()
			if updateResult != nil {
				hresult, _ := w.getIntProperty(updateResult, "HResult")
				result.HResult = hresult
				updateResult.Release()
				if hresult != 0 {
					result.Message = FormatHResult(hresult)
				}
			}
		}

		if resultCode != wuaResultSucceeded && resultCode != wuaResultSucceededReboot {
			msg := fmt.Sprintf("install failed with result code %d", resultCode)
			if result.HResult != 0 {
				msg += ": " + FormatHResult(result.HResult)
			}
			return fmt.Errorf("WUA install: %s", msg)
		}

		// Post-install verification: re-search to confirm installation
		if resultCode == wuaResultSucceeded || resultCode == wuaResultSucceededReboot {
			verifyUpdate, verifyErr := w.findUpdate(session, "IsInstalled=0", patchID)
			if verifyErr == nil && verifyUpdate != nil {
				// Still shows as not installed — likely needs reboot
				verifyUpdate.Release()
				if !result.RebootRequired {
					result.RebootRequired = true
				}
				result.Message = "installed but not verified — reboot may be required"
				log.Info("post-install verify: update still pending", "patchId", patchID)
			}
		}

		return nil
	})

	if err != nil {
		return InstallResult{}, err
	}

	return result, nil
}

// SearchDriverUpdates returns every pending, visible driver and firmware update.
// A result it cannot read fails the whole search: a partial list would read as
// "nothing for this machine", and a skip must never hide a degraded enumeration.
func (w *WindowsUpdateProvider) SearchDriverUpdates(ctx context.Context) ([]DriverUpdate, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var out []DriverUpdate
	err := w.withSession(func(session *ole.IDispatch) error {
		searcherVar, err := oleutil.CallMethod(session, "CreateUpdateSearcher")
		if err != nil {
			return fmt.Errorf("create searcher failed: %w", err)
		}
		searcher := searcherVar.ToIDispatch()
		if searcher == nil {
			return fmt.Errorf("create searcher failed: nil searcher")
		}
		defer searcher.Release()

		resultVar, err := w.callWithRetry("Search", func() (*ole.VARIANT, error) {
			return oleutil.CallMethod(searcher, "Search", driverSearchCriteria)
		})
		if err != nil {
			return fmt.Errorf("driver search failed: %w", err)
		}
		result := resultVar.ToIDispatch()
		if result == nil {
			return fmt.Errorf("driver search failed: nil result")
		}
		defer result.Release()

		// A search that failed says nothing about the machine. One that succeeded
		// with errors keeps its result, as before: one broken update service must
		// not stop a vendor lane.
		end := w.readSearchEnd(result)
		if err := end.failed(); err != nil {
			return fmt.Errorf("driver search failed: %w", err)
		}
		if problem := end.problem(); problem != "" {
			log.Info("WUA driver search may be incomplete", "reason", problem)
		}

		updatesVar, err := oleutil.GetProperty(result, "Updates")
		if err != nil {
			return fmt.Errorf("updates collection failed: %w", err)
		}
		updates := updatesVar.ToIDispatch()
		if updates == nil {
			return fmt.Errorf("updates collection missing")
		}
		defer updates.Release()

		countVar, err := oleutil.GetProperty(updates, "Count")
		if err != nil {
			return fmt.Errorf("updates count failed: %w", err)
		}
		count := int(countVar.Val)
		_ = countVar.Clear()

		found := make([]DriverUpdate, 0, count)
		for i := 0; i < count; i++ {
			if err := ctx.Err(); err != nil {
				return err
			}
			u, err := w.readDriverUpdate(updates, i)
			if err != nil {
				return fmt.Errorf("driver search result %d of %d unreadable: %w", i+1, count, err)
			}
			found = append(found, u)
		}
		out = found
		return nil
	})
	return out, err
}

func (w *WindowsUpdateProvider) readDriverUpdate(updates *ole.IDispatch, index int) (DriverUpdate, error) {
	itemVar, err := getCollectionItem(updates, index)
	if err != nil {
		return DriverUpdate{}, err
	}
	update := itemVar.ToIDispatch()
	if update == nil {
		return DriverUpdate{}, fmt.Errorf("no update object")
	}
	defer update.Release()

	identityVar, err := oleutil.GetProperty(update, "Identity")
	if err != nil {
		return DriverUpdate{}, err
	}
	identity := identityVar.ToIDispatch()
	if identity == nil {
		return DriverUpdate{}, fmt.Errorf("update identity missing")
	}
	defer identity.Release()
	id, err := w.getStringProperty(identity, "UpdateID")
	if err != nil {
		return DriverUpdate{}, err
	}
	return driverUpdateFrom(id, func(property string) (string, error) {
		return w.getStringProperty(update, property)
	})
}

// InstallDriverUpdates installs the given updates one at a time through
// InstallWithHook, so each gets the same skip, download and post-install checks
// as a patch job, and each reports its own outcome. Once ctx ends the rest are
// not started and report its error.
func (w *WindowsUpdateProvider) InstallDriverUpdates(ctx context.Context, ids []string) []DriverInstallOutcome {
	out := make([]DriverInstallOutcome, 0, len(ids))
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			out = append(out, DriverInstallOutcome{UpdateID: id, Err: err})
			continue
		}
		// The hook runs at the true mutation boundary: after the skip check and the
		// download, right before the installer is created.
		started := false
		res, err := w.InstallWithHook(id, func(string) { started = true })
		out = append(out, DriverInstallOutcome{UpdateID: id, Result: res, Err: err, InstallStarted: started})
	}
	return out
}

// Uninstall removes a Windows Update by update ID.
func (w *WindowsUpdateProvider) Uninstall(patchID string) error {
	return w.withSession(func(session *ole.IDispatch) error {
		update, err := w.findUpdate(session, "IsInstalled=1 and IsUninstallable=1", patchID)
		if err != nil {
			return err
		}
		defer update.Release()

		installer, err := w.createInstaller(session, update)
		if err != nil {
			return err
		}
		defer installer.Release()

		uninstallResultVar, err := oleutil.CallMethod(installer, "Uninstall")
		if err != nil {
			return fmt.Errorf("uninstall failed: %w", err)
		}

		uninstallResult := uninstallResultVar.ToIDispatch()
		if uninstallResult == nil {
			return fmt.Errorf("uninstall failed: missing result")
		}
		defer uninstallResult.Release()

		resultCode, _ := w.getIntProperty(uninstallResult, "ResultCode")
		if resultCode != wuaResultSucceeded && resultCode != wuaResultSucceededReboot {
			return fmt.Errorf("uninstall failed with result code %d", resultCode)
		}

		return nil
	})
}

// GetInstalled returns installed Windows Updates.
func (w *WindowsUpdateProvider) GetInstalled() ([]InstalledPatch, error) {
	patches, _, err := w.GetInstalledWithCompleteness()
	return patches, err
}

// GetInstalledWithCompleteness returns installed Windows Updates and whether
// the list is complete (#14480). The IsInstalled=1 search is a full listing,
// not a window. shouldExcludePatch still filters it: optional updates are
// never reported on either pass, and drivers are not reported while
// PatchExcludeDrivers is set. Those are left out of every run alike, so a
// complete run sweeps an installed driver row only after an operator turns
// driver reporting off. A search that WUA did not confirm as complete can miss
// installed updates, and an update WUA returned that could not be read is
// dropped while still installed, so such a run is not complete. The
// install-date read below never affects completeness.
func (w *WindowsUpdateProvider) GetInstalledWithCompleteness() ([]InstalledPatch, bool, error) {
	var patches []InstalledPatch
	complete := false
	err := w.withSession(func(session *ole.IDispatch) error {
		found, err := w.searchUpdates(session, "IsInstalled=1", true)
		if err != nil {
			return err
		}
		updates, problem, err := found.installed()
		if err != nil {
			return err
		}
		complete = problem == ""
		if !complete {
			log.Info("WUA installed search may be incomplete; installed list not reported as complete",
				"reason", problem)
		}

		for _, update := range updates {
			patches = append(patches, InstalledPatch{
				ID:       update.ID,
				Title:    update.Title,
				Version:  update.Version,
				KBNumber: update.KBNumber,
				Category: update.Category,
			})
		}

		// IUpdate's only date, LastDeploymentChangeTime, is when Microsoft
		// deployed the update, not when it was installed; the update history
		// records installs (#9723). A history failure leaves the dates
		// unknown, never the inventory.
		history, err := w.queryInstallHistory(session)
		if err != nil {
			log.Warn("WUA install history unavailable; install dates left unknown", "error", err.Error())
			return nil
		}
		applyWUAInstallDates(patches, newestWUAInstallDates(history))
		return nil
	})
	if err != nil {
		return patches, false, err
	}
	return patches, complete, nil
}

// queryInstallHistory reads Windows Update history entries 0 to
// maxWUAHistoryEntries-1. If any entry in that range that is, or could be, a
// successful install cannot be read, it returns an error and no entries: that
// entry could be an update's newest install, and answering from the rest
// would give an older date.
func (w *WindowsUpdateProvider) queryInstallHistory(session *ole.IDispatch) ([]wuaHistoryEntry, error) {
	searcherVar, err := oleutil.CallMethod(session, "CreateUpdateSearcher")
	if err != nil {
		return nil, fmt.Errorf("create searcher failed: %w", err)
	}
	searcher := searcherVar.ToIDispatch()
	if searcher == nil {
		return nil, fmt.Errorf("create searcher failed: nil searcher")
	}
	defer searcher.Release()

	totalVar, err := oleutil.CallMethod(searcher, "GetTotalHistoryCount")
	if err != nil {
		return nil, fmt.Errorf("history count failed: %w", err)
	}
	total := int(totalVar.Val)
	_ = totalVar.Clear()
	if total <= 0 {
		return nil, nil
	}
	if total > maxWUAHistoryEntries {
		log.Debug("WUA history longer than the read cap; older installs keep an unknown date",
			"total", total, "cap", maxWUAHistoryEntries)
		total = maxWUAHistoryEntries
	}

	historyVar, err := oleutil.CallMethod(searcher, "QueryHistory", 0, total)
	if err != nil {
		return nil, fmt.Errorf("query history failed: %w", err)
	}
	history := historyVar.ToIDispatch()
	if history == nil {
		return nil, fmt.Errorf("query history failed: nil collection")
	}
	defer history.Release()

	count, err := w.getIntProperty(history, "Count")
	if err != nil {
		return nil, fmt.Errorf("history entry count failed: %w", err)
	}

	entries := make([]wuaHistoryEntry, 0, count)
	unreadable := 0
	var firstErr error
	for i := 0; i < count; i++ {
		itemVar, err := getCollectionItem(history, i)
		if err != nil {
			unreadable++
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		item := itemVar.ToIDispatch()
		if item == nil {
			unreadable++
			if firstErr == nil {
				firstErr = fmt.Errorf("entry %d: nil dispatch", i)
			}
			continue
		}
		entry, err := w.readHistoryEntry(item)
		item.Release()
		if err != nil {
			unreadable++
			if firstErr == nil {
				firstErr = fmt.Errorf("entry %d (operation %d, result %d): %w", i, entry.Operation, entry.ResultCode, err)
			}
			continue
		}
		entries = append(entries, entry)
	}
	if unreadable > 0 {
		return nil, fmt.Errorf("%d of %d history entries unreadable (first: %w)", unreadable, count, firstErr)
	}
	return entries, nil
}

// readHistoryEntry reads the fields of one IUpdateHistoryEntry that date an
// install. Operation and ResultCode decide whether the entry can date one;
// an entry that cannot (an uninstall, a failed attempt) returns with only
// those two set, so an unusual row of that kind cannot fail the whole
// history. For a successful install, every field must read.
func (w *WindowsUpdateProvider) readHistoryEntry(item *ole.IDispatch) (wuaHistoryEntry, error) {
	var entry wuaHistoryEntry
	var err error
	if entry.Operation, err = w.getIntProperty(item, "Operation"); err != nil {
		return entry, fmt.Errorf("read Operation: %w", err)
	}
	if entry.ResultCode, err = w.getIntProperty(item, "ResultCode"); err != nil {
		return entry, fmt.Errorf("read ResultCode: %w", err)
	}
	if !isSuccessfulWUAInstall(entry.Operation, entry.ResultCode) {
		return entry, nil
	}

	dateVar, err := oleutil.GetProperty(item, "Date")
	if err != nil {
		return entry, fmt.Errorf("read Date: %w", err)
	}
	// WUA documents Date as UTC. go-ole labels the converted VT_DATE as UTC
	// without shifting it, and returns a float64 instead of a time.Time
	// when it cannot convert.
	t, ok := dateVar.Value().(time.Time)
	_ = dateVar.Clear()
	if !ok {
		return entry, fmt.Errorf("read Date: not convertible to a time")
	}
	entry.Date = t

	identityVar, err := oleutil.GetProperty(item, "UpdateIdentity")
	if err != nil {
		return entry, fmt.Errorf("read UpdateIdentity: %w", err)
	}
	identity := identityVar.ToIDispatch()
	if identity == nil {
		return entry, fmt.Errorf("read UpdateIdentity: nil dispatch")
	}
	entry.UpdateID, err = w.getStringProperty(identity, "UpdateID")
	identity.Release()
	if err != nil {
		return entry, fmt.Errorf("read UpdateID: %w", err)
	}
	return entry, nil
}

func (w *WindowsUpdateProvider) withSession(action func(session *ole.IDispatch) error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	// Pre-check: ensure Windows Update service is running
	svcCheck := checkWUServiceHealth()
	if !svcCheck.Passed {
		return fmt.Errorf("WU service pre-check failed: %s", svcCheck.Message)
	}

	if err := ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED); err != nil {
		return fmt.Errorf("failed to initialize COM: %w", err)
	}
	defer ole.CoUninitialize()

	unknown, err := oleutil.CreateObject("Microsoft.Update.Session")
	if err != nil {
		return fmt.Errorf("failed to create update session: %w", err)
	}
	defer unknown.Release()

	session, err := unknown.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return fmt.Errorf("failed to query update session: %w", err)
	}
	defer session.Release()

	return action(session)
}

// searchUpdates runs one WUA search. installed=true is the inventory pass
// (IsInstalled=1): the ring's feature-update policy filters what is OFFERED,
// never what is already installed, so an installed feature release stays in
// the inventory under every policy.
//
// The error is a search that could not be run or read. What a finished search
// proves is up to the caller, through the wuaSearchResult.
func (w *WindowsUpdateProvider) searchUpdates(session *ole.IDispatch, criteria string, installed bool) (wuaSearchResult, error) {
	searcherVar, err := oleutil.CallMethod(session, "CreateUpdateSearcher")
	if err != nil {
		return wuaSearchResult{}, fmt.Errorf("create searcher failed: %w", err)
	}

	searcher := searcherVar.ToIDispatch()
	if searcher == nil {
		return wuaSearchResult{}, fmt.Errorf("create searcher failed: nil searcher")
	}
	defer searcher.Release()

	searchStart := time.Now()
	resultVar, err := w.callWithRetry("Search", func() (*ole.VARIANT, error) {
		return oleutil.CallMethod(searcher, "Search", criteria)
	})
	searchDuration := time.Since(searchStart)
	if err != nil {
		return wuaSearchResult{}, fmt.Errorf("search failed (took %s): %w", searchDuration, err)
	}

	result := resultVar.ToIDispatch()
	if result == nil {
		return wuaSearchResult{}, fmt.Errorf("search failed: nil result")
	}
	defer result.Release()
	end := w.readSearchEnd(result)

	updatesVar, err := oleutil.GetProperty(result, "Updates")
	if err != nil {
		return wuaSearchResult{}, fmt.Errorf("updates collection failed: %w", err)
	}

	updates := updatesVar.ToIDispatch()
	if updates == nil {
		return wuaSearchResult{}, fmt.Errorf("updates collection missing")
	}
	defer updates.Release()

	countVar, err := oleutil.GetProperty(updates, "Count")
	if err != nil {
		return wuaSearchResult{}, fmt.Errorf("updates count failed: %w", err)
	}
	defer countVar.Clear()

	count := int(countVar.Val)
	patches := make([]AvailablePatch, 0, count)

	var excluded, parseErrors int
	for i := 0; i < count; i++ {
		itemVar, err := getCollectionItem(updates, i)
		if err != nil {
			parseErrors++
			continue
		}
		update := itemVar.ToIDispatch()
		if update == nil {
			parseErrors++
			continue
		}

		patch, err := w.updateToPatch(update)
		update.Release()
		if err != nil {
			parseErrors++
			continue
		}

		// Filter excluded update types
		if w.shouldExcludePatch(patch, installed) {
			excluded++
			continue
		}

		patches = append(patches, patch)
	}

	log.Info("WUA search done", "criteria", criteria, "raw", count, "returned", len(patches), "excluded", excluded, "parseErrors", parseErrors, "resultCode", end.code, "duration", searchDuration.String())
	return wuaSearchResult{patches: patches, unreadable: parseErrors, end: end}, nil
}

// readSearchEnd reads how a search ended from its ISearchResult.
func (w *WindowsUpdateProvider) readSearchEnd(result *ole.IDispatch) wuaSearchEnd {
	return readWUASearchEnd(
		func(property string) (int, error) { return w.getIntProperty(result, property) },
		func() []int { return w.searchWarnings(result) },
	)
}

// searchWarnings reads the HRESULTs of ISearchResult.Warnings. They only explain
// a search that did not succeed, so what cannot be read is left out.
func (w *WindowsUpdateProvider) searchWarnings(result *ole.IDispatch) []int {
	warningsVar, err := oleutil.GetProperty(result, "Warnings")
	if err != nil {
		return nil
	}
	warnings := warningsVar.ToIDispatch()
	if warnings == nil {
		return nil
	}
	defer warnings.Release()

	count, err := w.getIntProperty(warnings, "Count")
	if err != nil {
		return nil
	}
	var hresults []int
	for i := range min(count, maxWUASearchWarnings) {
		itemVar, err := getCollectionItem(warnings, i)
		if err != nil {
			continue
		}
		item := itemVar.ToIDispatch()
		if item == nil {
			continue
		}
		hresult, err := w.getIntProperty(item, "HResult")
		item.Release()
		if err == nil {
			hresults = append(hresults, hresult)
		}
	}
	return hresults
}

func (w *WindowsUpdateProvider) updateToPatch(update *ole.IDispatch) (AvailablePatch, error) {
	identityVar, err := oleutil.GetProperty(update, "Identity")
	if err != nil {
		return AvailablePatch{}, err
	}

	identity := identityVar.ToIDispatch()
	if identity == nil {
		return AvailablePatch{}, fmt.Errorf("update identity missing")
	}
	defer identity.Release()

	updateID, err := w.getStringProperty(identity, "UpdateID")
	if err != nil {
		return AvailablePatch{}, err
	}

	title, _ := w.getStringProperty(update, "Title")
	description, _ := w.getStringProperty(update, "Description")
	msrcSeverity, _ := w.getStringProperty(update, "MsrcSeverity")
	isDownloaded, _ := w.getBoolProperty(update, "IsDownloaded")
	maxSize, _ := w.getIntProperty(update, "MaxDownloadSize")
	rebootBehavior, _ := w.getIntProperty(update, "RebootBehavior")

	kbNumber := w.getKBNumber(update)
	categoryNames := w.categoryNames(update)
	category := classifyWindowsUpdateCategory(categoryNames)
	// Microsoft's MSRC rating when present, otherwise a rating derived from
	// the classification and title, labelled as derived (#9387).
	severity, severitySource := windowsSeverity(msrcSeverity, categoryNames, title)
	eulaAccepted, _ := w.getBoolProperty(update, "EulaAccepted")

	// IUpdate exposes no true "release date"; LastDeploymentChangeTime is the
	// proxy Windows Update itself uses, and matches the fallback collector's
	// behaviour (collectors/patches_windows.go). Empty when unavailable.
	releaseDate := w.getDateProperty(update, "LastDeploymentChangeTime")

	// Determine update type: software, driver, feature (a Windows feature
	// release: the Upgrades classification, or a BrowseOnly update whose
	// title is one — the flag clears once Microsoft pushes the release while
	// the classification stays) or optional (any other BrowseOnly update).
	typeVal, _ := w.getIntProperty(update, "Type")
	browseOnly, _ := w.getBoolProperty(update, "BrowseOnly")
	updateType := windowsUpdateType(typeVal, browseOnly, categoryNames, title)

	reportedType, reportedOwner := reportedWindowsUpdate(updateType, category, title, func(property string) (string, error) {
		return w.getStringProperty(update, property)
	})

	return AvailablePatch{
		ID:             updateID,
		Title:          title,
		Description:    description,
		Severity:       severity,
		SeveritySource: severitySource,
		Category:       category,
		KBNumber:       kbNumber,
		Size:           int64(maxSize),
		IsDownloaded:   isDownloaded,
		RebootRequired: rebootBehavior != 0,
		ReleaseDate:    releaseDate,
		UpdateType:     updateType,
		// Reported per device: the API keeps it off the shared patches row.
		ReportedUpdateType:  reportedType,
		ReportedUpdateOwner: reportedOwner,
		EulaAccepted:        eulaAccepted,
	}, nil
}

// getKBNumber extracts the first KB article ID from the update.
func (w *WindowsUpdateProvider) getKBNumber(update *ole.IDispatch) string {
	kbIDsVar, err := oleutil.GetProperty(update, "KBArticleIDs")
	if err != nil {
		return ""
	}

	kbIDs := kbIDsVar.ToIDispatch()
	if kbIDs == nil {
		return ""
	}
	defer kbIDs.Release()

	countVar, err := oleutil.GetProperty(kbIDs, "Count")
	if err != nil {
		return ""
	}
	count := int(countVar.Val)
	countVar.Clear()
	if count == 0 {
		return ""
	}

	itemVar, err := getCollectionItem(kbIDs, 0)
	if err != nil {
		return ""
	}
	defer itemVar.Clear()

	kb := itemVar.ToString()
	if kb != "" && !strings.HasPrefix(kb, "KB") {
		kb = "KB" + kb
	}
	return kb
}

// mapCategory maps the update's WUA categories to a normalized name.
func (w *WindowsUpdateProvider) mapCategory(update *ole.IDispatch) string {
	return classifyWindowsUpdateCategory(w.categoryNames(update))
}

// categoryNames returns every WUA category name on the update (classification
// plus product names). Nil when the categories cannot be read, which
// classifyWindowsUpdateCategory maps to "application".
func (w *WindowsUpdateProvider) categoryNames(update *ole.IDispatch) []string {
	catsVar, err := oleutil.GetProperty(update, "Categories")
	if err != nil {
		return nil
	}

	cats := catsVar.ToIDispatch()
	if cats == nil {
		return nil
	}
	defer cats.Release()

	countVar, err := oleutil.GetProperty(cats, "Count")
	if err != nil {
		return nil
	}
	catCount := int(countVar.Val)
	countVar.Clear()
	if catCount == 0 {
		return nil
	}

	// Collect ALL category names, not just index 0. A single update carries
	// several categories (e.g. a product name plus a classification); reading
	// only the first frequently landed on the product name and mislabelled the
	// update. classifyWindowsUpdateCategory picks the most-specific match.
	names := make([]string, 0, catCount)
	for i := 0; i < catCount; i++ {
		itemVar, err := getCollectionItem(cats, i)
		if err != nil {
			continue
		}
		cat := itemVar.ToIDispatch()
		if cat == nil {
			continue
		}
		name, _ := w.getStringProperty(cat, "Name")
		cat.Release()
		if name != "" {
			names = append(names, name)
		}
	}

	return names
}

func (w *WindowsUpdateProvider) findUpdate(session *ole.IDispatch, criteria, patchID string) (*ole.IDispatch, error) {
	searcherVar, err := oleutil.CallMethod(session, "CreateUpdateSearcher")
	if err != nil {
		return nil, fmt.Errorf("create searcher failed: %w", err)
	}

	searcher := searcherVar.ToIDispatch()
	if searcher == nil {
		return nil, fmt.Errorf("create searcher failed: nil searcher")
	}
	defer searcher.Release()

	resultVar, err := oleutil.CallMethod(searcher, "Search", criteria)
	if err != nil {
		return nil, fmt.Errorf("search failed: %w", err)
	}

	result := resultVar.ToIDispatch()
	if result == nil {
		return nil, fmt.Errorf("search failed: nil result")
	}
	defer result.Release()

	updatesVar, err := oleutil.GetProperty(result, "Updates")
	if err != nil {
		return nil, fmt.Errorf("updates collection failed: %w", err)
	}

	updates := updatesVar.ToIDispatch()
	if updates == nil {
		return nil, fmt.Errorf("updates collection missing")
	}
	defer updates.Release()

	countVar, err := oleutil.GetProperty(updates, "Count")
	if err != nil {
		return nil, fmt.Errorf("updates count failed: %w", err)
	}
	defer countVar.Clear()

	count := int(countVar.Val)
	// Results this loop could not read. A miss is only a trustworthy
	// "not offered" (skippable, #6910) when every result was inspected;
	// otherwise the target may be one of the unreadable items.
	unreadable := 0
	for i := 0; i < count; i++ {
		itemVar, err := getCollectionItem(updates, i)
		if err != nil {
			unreadable++
			continue
		}

		update := itemVar.ToIDispatch()
		if update == nil {
			unreadable++
			continue
		}

		identityVar, err := oleutil.GetProperty(update, "Identity")
		if err != nil {
			unreadable++
			update.Release()
			continue
		}

		identity := identityVar.ToIDispatch()
		if identity == nil {
			unreadable++
			update.Release()
			continue
		}

		updateID, idErr := w.getStringProperty(identity, "UpdateID")
		identity.Release()
		if idErr != nil || updateID == "" {
			unreadable++
		}

		if updateID == patchID {
			return update, nil
		}

		// Also match by KB number (e.g. "KB5007651")
		if strings.HasPrefix(patchID, "KB") {
			kb := w.getKBNumber(update)
			if kb == patchID {
				return update, nil
			}
		}

		update.Release()
	}

	// Only a miss asks how the search ended: an update that is in the list is
	// used whatever the code. A failed search is a search failure, not "no longer
	// offered". A search that succeeded with errors keeps the outcome it had.
	end := w.readSearchEnd(result)
	if err := end.failed(); err != nil {
		return nil, fmt.Errorf("search failed: %w", err)
	}
	if problem := end.problem(); problem != "" {
		log.Info("update not found by a WUA search that may be incomplete", "patchId", patchID, "criteria", criteria, "reason", problem)
	}
	return nil, updateNotFoundError(patchID, unreadable, count)
}

func (w *WindowsUpdateProvider) createInstaller(session *ole.IDispatch, update *ole.IDispatch) (*ole.IDispatch, error) {
	collectionObj, err := oleutil.CreateObject("Microsoft.Update.UpdateColl")
	if err != nil {
		return nil, fmt.Errorf("create update collection failed: %w", err)
	}
	defer collectionObj.Release()

	collection, err := collectionObj.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return nil, fmt.Errorf("update collection dispatch failed: %w", err)
	}

	_, err = oleutil.CallMethod(collection, "Add", update)
	if err != nil {
		collection.Release()
		return nil, fmt.Errorf("add update failed: %w", err)
	}

	installerVar, err := oleutil.CallMethod(session, "CreateUpdateInstaller")
	if err != nil {
		collection.Release()
		return nil, fmt.Errorf("create installer failed: %w", err)
	}

	installer := installerVar.ToIDispatch()
	if installer == nil {
		collection.Release()
		return nil, fmt.Errorf("create installer failed: nil installer")
	}

	if _, err := oleutil.PutProperty(installer, "Updates", collection); err != nil {
		installer.Release()
		collection.Release()
		return nil, fmt.Errorf("set installer updates failed: %w", err)
	}

	collection.Release()
	return installer, nil
}

// downloadUpdate downloads a single update using the WUA downloader.
// Used by Install() when the update is not yet downloaded.
func (w *WindowsUpdateProvider) downloadUpdate(session *ole.IDispatch, update *ole.IDispatch) error {
	collectionObj, err := oleutil.CreateObject("Microsoft.Update.UpdateColl")
	if err != nil {
		return fmt.Errorf("create update collection failed: %w", err)
	}
	defer collectionObj.Release()

	collection, err := collectionObj.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return fmt.Errorf("update collection dispatch failed: %w", err)
	}
	defer collection.Release()

	if _, err := oleutil.CallMethod(collection, "Add", update); err != nil {
		return fmt.Errorf("add update to collection failed: %w", err)
	}

	downloaderVar, err := oleutil.CallMethod(session, "CreateUpdateDownloader")
	if err != nil {
		return fmt.Errorf("create downloader failed: %w", err)
	}
	downloader := downloaderVar.ToIDispatch()
	if downloader == nil {
		return fmt.Errorf("create downloader failed: nil downloader")
	}
	defer downloader.Release()

	if _, err := oleutil.PutProperty(downloader, "Updates", collection); err != nil {
		return fmt.Errorf("set downloader updates failed: %w", err)
	}

	downloadResultVar, err := w.callWithRetry("Download", func() (*ole.VARIANT, error) {
		return oleutil.CallMethod(downloader, "Download")
	})
	if err != nil {
		return fmt.Errorf("download failed: %w", err)
	}

	downloadResult := downloadResultVar.ToIDispatch()
	if downloadResult == nil {
		return fmt.Errorf("download failed: nil result")
	}
	defer downloadResult.Release()

	resultCode, _ := w.getIntProperty(downloadResult, "ResultCode")
	if resultCode != wuaResultSucceeded {
		hresult := 0
		updateResultVar, urErr := oleutil.CallMethod(downloadResult, "GetUpdateResult", 0)
		if urErr == nil {
			ur := updateResultVar.ToIDispatch()
			if ur != nil {
				hresult, _ = w.getIntProperty(ur, "HResult")
				ur.Release()
			}
		}
		if hresult != 0 {
			return fmt.Errorf("download failed with result code %d: %s", resultCode, FormatHResult(hresult))
		}
		return fmt.Errorf("download failed with result code %d", resultCode)
	}

	log.Info("update downloaded successfully")
	return nil
}

// Download pre-downloads patches by their update IDs.
// Implements DownloadableProvider.
func (w *WindowsUpdateProvider) Download(patchIDs []string, progress ProgressCallback) ([]DownloadResult, error) {
	var results []DownloadResult

	err := w.withSession(func(session *ole.IDispatch) error {
		// Build collection of updates to download
		collectionObj, err := oleutil.CreateObject("Microsoft.Update.UpdateColl")
		if err != nil {
			return fmt.Errorf("create update collection failed: %w", err)
		}
		defer collectionObj.Release()

		collection, err := collectionObj.QueryInterface(ole.IID_IDispatch)
		if err != nil {
			return fmt.Errorf("update collection dispatch failed: %w", err)
		}
		defer collection.Release()

		// Map update IDs to their info for progress reporting
		type updateInfo struct {
			id    string
			title string
			size  int64
		}
		var updateInfos []updateInfo

		for i, patchID := range patchIDs {
			if progress != nil {
				progress(ProgressEvent{
					Phase:       "searching",
					PatchID:     patchID,
					CurrentItem: i + 1,
					TotalItems:  len(patchIDs),
					Message:     fmt.Sprintf("Searching for update %s", patchID),
				})
			}

			update, err := w.findUpdate(session, "IsInstalled=0", patchID)
			if err != nil {
				results = append(results, DownloadResult{
					PatchID: patchID,
					Success: false,
					Message: fmt.Sprintf("update not found: %v", err),
				})
				continue
			}

			if termsErr := w.ensureLicenseTerms(update); termsErr != nil {
				update.Release()
				results = append(results, DownloadResult{
					PatchID: patchID,
					Success: false,
					Message: termsErr.Error(),
				})
				continue
			}

			title, _ := w.getStringProperty(update, "Title")
			maxSize, _ := w.getIntProperty(update, "MaxDownloadSize")
			updateInfos = append(updateInfos, updateInfo{id: patchID, title: title, size: int64(maxSize)})

			_, err = oleutil.CallMethod(collection, "Add", update)
			update.Release()
			if err != nil {
				results = append(results, DownloadResult{
					PatchID: patchID,
					Success: false,
					Message: fmt.Sprintf("failed to add to collection: %v", err),
				})
			}
		}

		if len(updateInfos) == 0 {
			return nil
		}

		// Create downloader
		downloaderVar, err := oleutil.CallMethod(session, "CreateUpdateDownloader")
		if err != nil {
			return fmt.Errorf("create downloader failed: %w", err)
		}

		downloader := downloaderVar.ToIDispatch()
		if downloader == nil {
			return fmt.Errorf("create downloader failed: nil downloader")
		}
		defer downloader.Release()

		if _, err := oleutil.PutProperty(downloader, "Updates", collection); err != nil {
			return fmt.Errorf("set downloader updates failed: %w", err)
		}

		// Report download starting
		if progress != nil {
			var totalSize int64
			for _, info := range updateInfos {
				totalSize += info.size
			}
			progress(ProgressEvent{
				Phase:      "downloading",
				TotalItems: len(updateInfos),
				BytesTotal: totalSize,
				Message:    fmt.Sprintf("Downloading %d updates", len(updateInfos)),
			})
		}

		// Synchronous download with retry for concurrent operation conflicts
		downloadResultVar, err := w.callWithRetry("Download", func() (*ole.VARIANT, error) {
			return oleutil.CallMethod(downloader, "Download")
		})
		if err != nil {
			return fmt.Errorf("download failed: %w", err)
		}

		downloadResult := downloadResultVar.ToIDispatch()
		if downloadResult == nil {
			return fmt.Errorf("download failed: nil result")
		}
		defer downloadResult.Release()

		resultCode, _ := w.getIntProperty(downloadResult, "ResultCode")

		// Check per-update results
		for i, info := range updateInfos {
			updateResultVar, err := oleutil.CallMethod(downloadResult, "GetUpdateResult", i)
			if err != nil {
				results = append(results, DownloadResult{
					PatchID: info.id,
					Success: resultCode == wuaResultSucceeded,
					Message: fmt.Sprintf("download result code: %d", resultCode),
				})
				continue
			}

			updateResult := updateResultVar.ToIDispatch()
			if updateResult == nil {
				results = append(results, DownloadResult{
					PatchID: info.id,
					Success: false,
					Message: "missing update result",
				})
				continue
			}

			code, _ := w.getIntProperty(updateResult, "ResultCode")
			hresult, _ := w.getIntProperty(updateResult, "HResult")
			updateResult.Release()

			success := code == wuaResultSucceeded
			msg := fmt.Sprintf("result code: %d", code)
			if hresult != 0 {
				msg = fmt.Sprintf("result code: %d, %s", code, FormatHResult(hresult))
			}

			results = append(results, DownloadResult{
				PatchID:    info.id,
				Success:    success,
				Message:    msg,
				ResultCode: code,
			})

			if progress != nil {
				pct := float64(i+1) / float64(len(updateInfos)) * 100
				progress(ProgressEvent{
					Phase:       "downloading",
					PatchID:     info.id,
					PatchTitle:  info.title,
					Percent:     pct,
					CurrentItem: i + 1,
					TotalItems:  len(updateInfos),
					Message:     fmt.Sprintf("Downloaded %s", info.title),
				})
			}
		}

		return nil
	})

	return results, err
}

// InstallWithProgress installs a patch and reports progress.
// Implements DownloadableProvider.
func (w *WindowsUpdateProvider) InstallWithProgress(patchID string, progress ProgressCallback) (InstallResult, error) {
	if progress != nil {
		progress(ProgressEvent{
			Phase:       "installing",
			PatchID:     patchID,
			Percent:     0,
			CurrentItem: 1,
			TotalItems:  1,
			Message:     fmt.Sprintf("Installing update %s", patchID),
		})
	}

	result, err := w.Install(patchID)

	if progress != nil {
		msg := "Install completed"
		if err != nil {
			msg = fmt.Sprintf("Install failed: %v", err)
		}
		progress(ProgressEvent{
			Phase:       "installing",
			PatchID:     patchID,
			Percent:     100,
			CurrentItem: 1,
			TotalItems:  1,
			Message:     msg,
		})
	}

	return result, err
}

// callWithRetry wraps a WUA COM call with retry logic for WU_E_OPERATIONINPROGRESS errors.
// Retries up to 3 times with exponential backoff (5s, 10s, 20s).
func (w *WindowsUpdateProvider) callWithRetry(operation string, fn func() (*ole.VARIANT, error)) (*ole.VARIANT, error) {
	backoffs := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second}

	result, err := fn()
	if err == nil {
		return result, nil
	}

	errStr := err.Error()
	for attempt, backoff := range backoffs {
		if !isOperationInProgressError(errStr) {
			return nil, err
		}

		log.Warn("WUA operation in progress, retrying",
			"operation", operation, "attempt", attempt+2, "backoff", backoff)
		time.Sleep(backoff)

		result, err = fn()
		if err == nil {
			return result, nil
		}
		errStr = err.Error()
	}

	return nil, fmt.Errorf("%s failed after retries: %w", operation, err)
}

// isOperationInProgressError checks if a COM error string contains WUA concurrent operation codes.
func isOperationInProgressError(errStr string) bool {
	return strings.Contains(errStr, "8024000E") || strings.Contains(errStr, "80240016")
}

// ensureLicenseTerms applies the rule of the same name to one update.
func (w *WindowsUpdateProvider) ensureLicenseTerms(update *ole.IDispatch) error {
	return ensureLicenseTerms(
		func() (bool, error) { return w.getBoolProperty(update, "EulaAccepted") },
		w.autoAcceptsLicenseTerms(),
		func() error {
			_, err := oleutil.CallMethod(update, "AcceptEula")
			return err
		},
	)
}

// shouldExcludePatch returns true if the patch should be filtered out based on config.
func (w *WindowsUpdateProvider) shouldExcludePatch(patch AvailablePatch, installed bool) bool {
	// Optional (BrowseOnly, non-feature) updates were never surfaced; keep it
	// that way on both passes.
	if patch.UpdateType == UpdateTypeOptional {
		return true
	}
	if w.cfg != nil && w.cfg.PatchExcludeDrivers && patch.UpdateType == UpdateTypeDriver {
		log.Debug("excluding driver update", "title", patch.Title, "id", patch.ID)
		return true
	}
	// Windows feature releases follow the ring's policy (block / allow / pin),
	// pushed by the heartbeat; the local config key is only an operator kill
	// switch that always excludes them. The policy governs what is offered, so
	// the installed-inventory pass is exempt.
	if installed {
		return false
	}
	killSwitch := w.cfg != nil && w.cfg.PatchExcludeFeatureUpdates
	if excludeFeatureUpdate(killSwitch, w.currentFeatureUpdatePolicy(), patch) {
		log.Debug("excluding feature update", "title", patch.Title, "id", patch.ID)
		return true
	}

	return false
}

func (w *WindowsUpdateProvider) getStringProperty(dispatch *ole.IDispatch, name string) (string, error) {
	value, err := oleutil.GetProperty(dispatch, name)
	if err != nil {
		return "", err
	}
	defer value.Clear()
	return value.ToString(), nil
}

func (w *WindowsUpdateProvider) getIntProperty(dispatch *ole.IDispatch, name string) (int, error) {
	value, err := oleutil.GetProperty(dispatch, name)
	if err != nil {
		return 0, err
	}
	defer value.Clear()
	return int(value.Val), nil
}

// getDateProperty reads a VT_DATE property (e.g. LastDeploymentChangeTime) and
// formats it as an ISO date (yyyy-MM-dd). Returns "" on any error or a zero
// value, so a missing date never blocks the rest of the patch report.
func (w *WindowsUpdateProvider) getDateProperty(dispatch *ole.IDispatch, name string) string {
	value, err := oleutil.GetProperty(dispatch, name)
	if err != nil {
		return ""
	}
	defer value.Clear()

	if t, ok := value.Value().(time.Time); ok && !t.IsZero() {
		return t.Format("2006-01-02")
	}
	return ""
}

func (w *WindowsUpdateProvider) getBoolProperty(dispatch *ole.IDispatch, name string) (bool, error) {
	value, err := oleutil.GetProperty(dispatch, name)
	if err != nil {
		return false, err
	}
	defer value.Clear()

	if value.Val == 0 {
		return false, nil
	}
	return true, nil
}

// getCollectionItem retrieves an item from a COM collection by index.
// Uses DISPID 0 (default property) which works even when "Item" name lookup
// fails in Session 0 or non-interactive service contexts.
func getCollectionItem(collection *ole.IDispatch, index int) (*ole.VARIANT, error) {
	// First try by name — works on most Windows builds
	result, err := oleutil.GetProperty(collection, "Item", index)
	if err == nil {
		return result, nil
	}

	// Fallback: invoke DISPID 0 (default/Item property) directly via raw dispatch
	return collection.Invoke(0, ole.DISPATCH_PROPERTYGET, index)
}
