package patching

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

// swVersTimeout bounds `sw_vers -productVersion`, which answers at once.
const swVersTimeout = 10 * time.Second

// AppleSoftwareUpdateProvider integrates with macOS softwareupdate.
//
// Like apt.go, its files carry no build tag, so that their tests run on every CI
// platform. Only defaults_darwin.go registers it.
type AppleSoftwareUpdateProvider struct {
	// answers reports whether a server of Apple answers this Mac
	// (macOSServersBlocked). Without it nothing is claimed about them.
	answers func(server string) bool
}

// NewAppleSoftwareUpdateProvider creates a new AppleSoftwareUpdateProvider.
func NewAppleSoftwareUpdateProvider() *AppleSoftwareUpdateProvider {
	return &AppleSoftwareUpdateProvider{answers: appleServerAnswers}
}

func (p *AppleSoftwareUpdateProvider) ID() string {
	return "apple-softwareupdate"
}

func (p *AppleSoftwareUpdateProvider) Name() string {
	return "Apple Software Update"
}

// listSoftwareUpdates runs the tool once (softwareUpdateListResult).
func listSoftwareUpdates() ([]AvailablePatch, error) {
	output, runErr := procspawn.Command("softwareupdate", "-l").CombinedOutput()
	return softwareUpdateListResult(output, runErr)
}

// Scan lists the available updates.
func (p *AppleSoftwareUpdateProvider) Scan() ([]AvailablePatch, error) {
	patches, err := listSoftwareUpdates()
	if err == nil && !offersMacOS(patches) {
		patches, err = p.checkNoMacOSUpdate(patches)
	}
	if len(patches) > 0 {
		markAppleMajorUpgrades(patches, installedMacOSVersion())
	}
	return patches, err
}

// installedMacOSVersion is the running macOS version ("15.7.1"), or "" when
// sw_vers fails; then no update is marked as a major upgrade.
func installedMacOSVersion() string {
	output, err := commandOutputWithTimeout(swVersTimeout, "sw_vers", "-productVersion")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(output))
}

func (p *AppleSoftwareUpdateProvider) Install(patchID string) (InstallResult, error) {
	if patchID == "" {
		return InstallResult{}, fmt.Errorf("patch ID is required")
	}

	// If the patchID doesn't look like a softwareupdate label (e.g. it's a
	// human-readable title like "Safari"), try to resolve it to the actual
	// label by running a fresh scan. softwareupdate labels typically contain
	// version numbers with dashes (e.g. "Safari18.3-18.3").
	resolvedID := patchID
	if !looksLikeSoftwareUpdateLabel(patchID) {
		if label := p.resolveLabel(patchID); label != "" {
			resolvedID = label
		}
	}

	cmd := procspawn.Command("softwareupdate", "--agree-to-license", "-i", resolvedID)
	output, err := cmd.CombinedOutput()
	outStr := strings.TrimSpace(string(output))
	if err != nil {
		return InstallResult{}, fmt.Errorf("softwareupdate install failed: %w: %s", err, outStr)
	}

	// softwareupdate exits 0 even when no matching update is found.
	// Detect this and report it as an error so the operation isn't
	// falsely recorded as successful.
	lower := strings.ToLower(outStr)
	if isNoOpSoftwareUpdateOutput(lower) {
		return InstallResult{}, fmt.Errorf("softwareupdate did not install %q — update not found or already installed. Output: %s", resolvedID, outStr)
	}

	rebootRequired := strings.Contains(lower, "restart") || strings.Contains(lower, "reboot")

	return InstallResult{
		PatchID:        patchID,
		RebootRequired: rebootRequired,
		Message:        outStr,
	}, nil
}

// looksLikeSoftwareUpdateLabel returns true if the ID looks like an actual
// softwareupdate label (contains a dash followed by a version number).
// Labels look like "Safari18.3-18.3", "macOS Sequoia 15.3.2-15.3.2".
func looksLikeSoftwareUpdateLabel(id string) bool {
	// Labels contain at least one dash followed by a digit
	idx := strings.LastIndex(id, "-")
	if idx < 0 || idx >= len(id)-1 {
		return false
	}
	after := id[idx+1:]
	return len(after) > 0 && after[0] >= '0' && after[0] <= '9'
}

// resolveLabel runs a fresh `softwareupdate -l` and attempts to match the
// given title or partial name to an available update's label.
func (p *AppleSoftwareUpdateProvider) resolveLabel(titleOrName string) string {
	// A list that may not be the whole one can still have the label, so only
	// what was found counts here. A failed scan has found nothing.
	available, _ := p.Scan()
	if len(available) == 0 {
		return ""
	}

	lower := strings.ToLower(strings.TrimSpace(titleOrName))

	// Exact title match first
	for _, patch := range available {
		if strings.ToLower(patch.Title) == lower {
			return patch.ID
		}
	}

	// Try matching title + version (e.g. "Safari 18.3")
	for _, patch := range available {
		combined := strings.ToLower(patch.Title + " " + patch.Version)
		if combined == lower {
			return patch.ID
		}
	}

	// Prefix match (e.g. "Safari" matches "Safari18.3-18.3")
	for _, patch := range available {
		if strings.HasPrefix(strings.ToLower(patch.ID), lower) {
			return patch.ID
		}
	}

	return ""
}

// isNoOpSoftwareUpdateOutput returns true if the (lowercased) output indicates
// that softwareupdate didn't actually install anything.
func isNoOpSoftwareUpdateOutput(lower string) bool {
	if strings.Contains(lower, "no new software available") ||
		strings.Contains(lower, "no updates are available") ||
		strings.Contains(lower, "no updates found") {
		return true
	}
	// If the output is essentially empty, nothing happened
	if strings.TrimSpace(lower) == "" {
		return true
	}
	// Positive indicators that an install actually happened
	if strings.Contains(lower, "installing") ||
		strings.Contains(lower, "installed") ||
		strings.Contains(lower, "downloaded") ||
		strings.Contains(lower, "done with") ||
		strings.Contains(lower, "done.") {
		return false
	}
	// If the output is very short (< 40 chars) and doesn't contain
	// positive indicators, it's suspicious — treat as no-op.
	// Normal install output is multi-line with progress info.
	if len(strings.TrimSpace(lower)) < 40 {
		return true
	}
	return false
}

func (p *AppleSoftwareUpdateProvider) Uninstall(patchID string) error {
	return fmt.Errorf("apple software updates cannot be uninstalled automatically: %s", patchID)
}

func (p *AppleSoftwareUpdateProvider) GetInstalled() ([]InstalledPatch, error) {
	cmd := procspawn.Command("system_profiler", "SPInstallHistoryDataType", "-json")
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("system_profiler install history failed: %w", err)
	}

	return parseAppleInstallHistory(output, time.Now(), 90*24*time.Hour)
}

func parseAppleInstallHistory(output []byte, now time.Time, maxAge time.Duration) ([]InstalledPatch, error) {
	var result struct {
		SPInstallHistoryDataType []struct {
			Name        string `json:"_name"`
			Version     string `json:"install_version"`
			Source      string `json:"package_source"`
			InstallDate string `json:"install_date"`
		} `json:"SPInstallHistoryDataType"`
	}

	if err := json.Unmarshal(output, &result); err != nil {
		return nil, fmt.Errorf("parse install history failed: %w", err)
	}

	cutoff := now.Add(-maxAge)
	installed := make([]InstalledPatch, 0, len(result.SPInstallHistoryDataType))
	// The history lists an item once per install, and every entry is sent
	// under the same ID. Keep one per ID, the newest dated install, so the
	// date and version the API stores are the latest install's (#9723).
	index := make(map[string]int, len(result.SPInstallHistoryDataType))
	newest := make([]time.Time, 0, len(result.SPInstallHistoryDataType))
	for _, item := range result.SPInstallHistoryDataType {
		if item.Name == "" || isIgnoredInstallHistoryItem(item.Name) {
			continue
		}
		if !isApplePackageSource(item.Source) {
			continue
		}

		installTime, parseErr := time.Parse("2006-01-02T15:04:05Z", item.InstallDate)
		if parseErr != nil {
			installTime, parseErr = time.Parse("2006-01-02", item.InstallDate)
		}
		if parseErr == nil && installTime.Before(cutoff) {
			continue
		}

		patch := InstalledPatch{
			ID:      item.Name,
			Title:   item.Name,
			Version: item.Version,
		}
		if parseErr == nil {
			patch.InstalledAt = installTime.UTC().Format(time.RFC3339)
		} else {
			installTime = time.Time{}
		}

		if i, seen := index[patch.ID]; seen {
			// An undated entry (zero time) never replaces a dated one; on
			// equal times the later-listed entry wins, as it did when every
			// entry was sent and the API kept the last.
			if !installTime.Before(newest[i]) {
				installed[i] = patch
				newest[i] = installTime
			}
			continue
		}
		index[patch.ID] = len(installed)
		installed = append(installed, patch)
		newest = append(newest, installTime)
	}

	return installed, nil
}

func isApplePackageSource(source string) bool {
	source = strings.TrimSpace(strings.ToLower(source))
	if source == "" {
		return true
	}
	return strings.Contains(source, "apple")
}

func isIgnoredInstallHistoryItem(name string) bool {
	return strings.HasPrefix(name, "MAContent") ||
		strings.HasPrefix(name, "MobileAssets") ||
		strings.Contains(name, "AssetPack")
}

func parseSoftwareUpdateList(output []byte) []AvailablePatch {
	scanner := bufio.NewScanner(bytes.NewReader(output))
	labelPattern := regexp.MustCompile(`^\s*\*\s+Label:\s+(.+)$`)
	titlePattern := regexp.MustCompile(`Title:\s*([^,]+)`)
	versionPattern := regexp.MustCompile(`Version:\s*([^,]+)`)
	restartPattern := regexp.MustCompile(`Action:\s*restart`)

	patches := []AvailablePatch{}
	var current *AvailablePatch

	flush := func() {
		if current != nil && current.ID != "" {
			patches = append(patches, *current)
		}
	}

	for scanner.Scan() {
		line := scanner.Text()
		if matches := labelPattern.FindStringSubmatch(line); len(matches) > 1 {
			flush()
			label := strings.TrimSpace(matches[1])
			current = &AvailablePatch{
				ID:       label,
				Title:    label,
				KBNumber: label, // Preserve the exact label for round-trip install resolution
			}
			continue
		}

		if current == nil {
			continue
		}

		if matches := titlePattern.FindStringSubmatch(line); len(matches) > 1 {
			current.Title = strings.TrimSpace(matches[1])
		}
		if matches := versionPattern.FindStringSubmatch(line); len(matches) > 1 {
			current.Version = strings.TrimSpace(matches[1])
		}
		if restartPattern.MatchString(line) {
			if current.Description == "" {
				current.Description = "restart required"
			} else {
				current.Description += "; restart required"
			}
		}
	}

	flush()
	return patches
}
