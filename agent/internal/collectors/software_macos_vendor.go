package collectors

import (
	"encoding/json"
	"regexp"
	"strings"
)

const developerIDApplicationPrefix = "Developer ID Application:"

// appleTeamIDSuffix matches the "(TEAMID)" that ends a signing certificate name.
var appleTeamIDSuffix = regexp.MustCompile(`\s*\([A-Z0-9]{10}\)$`)

// macOSVendor picks the publisher for an application from system_profiler data.
// obtained_from only says where an app came from, so for Developer ID apps the
// name comes from the signing certificate. signedBy is decoded separately so an
// unexpected shape cannot fail the whole inventory.
func macOSVendor(obtainedFrom string, signedBy json.RawMessage) string {
	vendor := normalizeVendor(obtainedFrom)
	if vendor != "Identified Developer" {
		return vendor
	}
	if name := developerIDName(signedBy); name != "" {
		return name
	}
	return vendor
}

// developerIDName returns the developer name from the Developer ID Application
// certificate in signed_by, or "" when there is none.
func developerIDName(signedBy json.RawMessage) string {
	var chain []string
	if err := json.Unmarshal(signedBy, &chain); err != nil {
		return ""
	}
	for _, certificate := range chain {
		name, ok := strings.CutPrefix(certificate, developerIDApplicationPrefix)
		if !ok {
			continue
		}
		return strings.TrimSpace(appleTeamIDSuffix.ReplaceAllString(strings.TrimSpace(name), ""))
	}
	return ""
}

// normalizeVendor converts obtained_from values to human-readable vendor strings
func normalizeVendor(obtainedFrom string) string {
	switch strings.ToLower(obtainedFrom) {
	case "apple":
		return "Apple"
	case "mac_app_store", "mac app store":
		return "Mac App Store"
	case "identified_developer", "identified developer":
		return "Identified Developer"
	case "unknown":
		return "Unknown"
	default:
		return obtainedFrom
	}
}
