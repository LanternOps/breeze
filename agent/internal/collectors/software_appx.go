package collectors

import (
	"encoding/xml"
	"io"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// SoftwareScopeStore marks a Store (MSIX) app. Breeze only observes these (#15369).
const SoftwareScopeStore = "store"

// appxFullNamePattern is Name_Version_Architecture_ResourceID_PublisherID.
var appxFullNamePattern = regexp.MustCompile(`^([A-Za-z0-9.-]+)_(\d+\.\d+\.\d+\.\d+)_[A-Za-z0-9]+_([A-Za-z0-9.~-]*)_[a-z0-9]{13}$`)

// parseAppxFullName returns the name and version of an app package. ok is false for a
// resource package (a language or a display scale), a bundle and for anything that is no package name.
func parseAppxFullName(fullName string) (name, version string, ok bool) {
	m := appxFullNamePattern.FindStringSubmatch(fullName)
	if m == nil {
		return "", "", false
	}
	if m[3] == "~" {
		return "", "", false // a bundle, whose version is not the version of the app
	}
	if m[1] == "Microsoft.Winget.Source" {
		return "", "", false // winget's package index, no app: it gets a new version all the time
	}
	for _, prefix := range []string{"split.", "language-", "scale-"} {
		if strings.HasPrefix(strings.ToLower(m[3]), prefix) {
			return "", "", false
		}
	}
	return m[1], m[2], true
}

// appxPublisher reads the publisher's display name from an AppxManifest.xml. It is empty
// when the manifest only refers to a translated text.
func appxPublisher(manifest io.Reader) string {
	var doc struct {
		Publisher string `xml:"Properties>PublisherDisplayName"`
	}
	if err := xml.NewDecoder(io.LimitReader(manifest, 4<<20)).Decode(&doc); err != nil {
		return ""
	}
	publisher := strings.TrimSpace(doc.Publisher)
	if strings.HasPrefix(strings.ToLower(publisher), "ms-resource:") {
		return ""
	}
	return publisher
}

// lowestAppVersions keeps one entry per app: users can have different versions of the same
// app, and the oldest one decides whether the device needs attention.
func lowestAppVersions(items []SoftwareItem) []SoftwareItem {
	lowest := make(map[string]SoftwareItem, len(items))
	for _, item := range items {
		key := strings.ToLower(item.Name)
		if known, ok := lowest[key]; !ok || compareAppxVersions(item.Version, known.Version) < 0 {
			lowest[key] = item
		}
	}
	out := make([]SoftwareItem, 0, len(lowest))
	for _, item := range lowest {
		out = append(out, item)
	}
	slices.SortFunc(out, func(a, b SoftwareItem) int { return strings.Compare(a.Name, b.Name) })
	return out
}

// compareAppxVersions compares two versions of the form a.b.c.d.
func compareAppxVersions(a, b string) int {
	return slices.Compare(appxVersionParts(a), appxVersionParts(b))
}

func appxVersionParts(version string) []uint64 {
	fields := strings.Split(version, ".")
	parts := make([]uint64, len(fields))
	for i, field := range fields {
		parts[i], _ = strconv.ParseUint(field, 10, 64)
	}
	return parts
}
