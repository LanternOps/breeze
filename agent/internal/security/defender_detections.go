package security

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Microsoft Defender detections (#3695).
//
// Get-MpThreatDetection lists what Defender found on this host and what it did
// about it. The threat's name and severity are only on Get-MpThreat, joined by
// ThreatID. The numeric codes are sent as Defender reports them; the API maps
// them, so a wrong mapping can be corrected without an agent release.

const (
	// The API refuses more than 100 detections or 100 characters of ID.
	defenderDetectionsMax    = 100
	defenderDetectionIDMax   = 100
	defenderResourcesMax     = 10
	defenderResourceMaxRunes = 1000
)

// defenderDetectionsPS uses single quotes only, because it is passed as one
// -Command argument. Times go out in UTC with the round-trip format.
const defenderDetectionsPS = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; ` +
	`$found=@(Get-MpThreatDetection | Sort-Object LastThreatStatusChangeTime -Descending | Select-Object -First 100); ` +
	`$threats=@{}; if ($found.Count -gt 0) { foreach ($t in @(Get-MpThreat)) { $threats[[string]$t.ThreatID]=$t } }; ` +
	`$rows=@(foreach ($d in $found) { $t=$threats[[string]$d.ThreatID]; ` +
	`$first=''; if ($d.InitialDetectionTime) { $first=$d.InitialDetectionTime.ToUniversalTime().ToString('o') }; ` +
	`$last=''; if ($d.LastThreatStatusChangeTime) { $last=$d.LastThreatStatusChangeTime.ToUniversalTime().ToString('o') }; ` +
	`[pscustomobject]@{ detectionId=[string]$d.DetectionID; threatId=[string]$d.ThreatID; threatName=[string]$t.ThreatName; ` +
	`severityId=[int]$t.SeverityID; categoryId=[int]$t.CategoryID; statusId=[int]$d.ThreatStatusID; ` +
	`initialDetectionTime=$first; statusChangedTime=$last; processName=[string]$d.ProcessName; ` +
	`resources=@($d.Resources | Select-Object -First 10 | ForEach-Object { [string]$_ }) } }); ` +
	`ConvertTo-Json -InputObject @{ detections=$rows } -Depth 4 -Compress`

// DefenderDetection is one entry of Defender's detection list.
type DefenderDetection struct {
	DetectionID          string   `json:"detectionId"`
	ThreatID             string   `json:"threatId,omitempty"`
	ThreatName           string   `json:"threatName,omitempty"`
	SeverityID           int      `json:"severityId"`
	CategoryID           int      `json:"categoryId"`
	StatusID             int      `json:"statusId"`
	InitialDetectionTime string   `json:"initialDetectionTime,omitempty"`
	StatusChangedTime    string   `json:"statusChangedTime,omitempty"`
	ProcessName          string   `json:"processName,omitempty"`
	Resources            []string `json:"resources,omitempty"`
}

// collectDefenderDetections is platform-neutral, like collectDefenderStatus,
// so it is tested on every OS. It shares the availability gate: a host without
// a working Defender pays no extra PowerShell start.
func collectDefenderDetections() ([]DefenderDetection, error) {
	if defenderAvailability.unavailable() {
		return nil, errDefenderNotAvailable
	}
	output, err := runDefenderPowerShell(30*time.Second, defenderDetectionsPS)
	if err != nil {
		if strings.Contains(strings.ToLower(output), defenderServiceDisabledHRESULT) {
			defenderAvailability.markUnavailable("HRESULT "+defenderServiceDisabledHRESULT, defenderServiceDisabledTTL)
			return nil, errDefenderNotAvailable
		}
		if errors.Is(err, errDefenderStatusTimeout) {
			return nil, errors.New("defender detections timed out")
		}
		return nil, fmt.Errorf("defender detections command failed: %w: %s", err, truncateForLog(strings.TrimSpace(output), 300))
	}
	return parseDefenderDetections(output)
}

func parseDefenderDetections(output string) ([]DefenderDetection, error) {
	start := strings.Index(output, `{"detections"`)
	if start < 0 {
		return nil, errors.New("defender detections output holds no result")
	}
	var raw struct {
		Detections []DefenderDetection `json:"detections"`
	}
	// A decoder, not Unmarshal: text that PowerShell prints after the result
	// is not part of it.
	if err := json.NewDecoder(strings.NewReader(output[start:])).Decode(&raw); err != nil {
		return nil, fmt.Errorf("failed to parse defender detections: %w", err)
	}

	detections := make([]DefenderDetection, 0, len(raw.Detections))
	for _, d := range raw.Detections {
		d.DetectionID = strings.TrimSpace(d.DetectionID)
		// Without its ID a detection cannot be told apart from a repeat.
		if d.DetectionID == "" || len(d.DetectionID) > defenderDetectionIDMax {
			continue
		}
		if len(d.Resources) > defenderResourcesMax {
			d.Resources = d.Resources[:defenderResourcesMax]
		}
		for i, resource := range d.Resources {
			if runes := []rune(resource); len(runes) > defenderResourceMaxRunes {
				d.Resources[i] = string(runes[:defenderResourceMaxRunes])
			}
		}
		detections = append(detections, d)
		if len(detections) == defenderDetectionsMax {
			break
		}
	}
	return detections, nil
}
