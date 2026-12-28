package patching

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// validChocoPkgName matches valid Chocolatey package names (alphanumeric, dots, hyphens).
var validChocoPkgName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.\-]{0,127}$`)

// chocoSourceFailedMessages start the line choco writes for a source that gave
// no answer: choco 2 the first, choco 1 the second. It goes on with the other
// sources and ends with exit code 0.
var chocoSourceFailedMessages = []string{"Unable to connect to source", "Error retrieving packages from source"}

// parseChocoOutdated reads the output of `choco outdated -r`: a line
// "name|installed|available|pinned" for each package. When a source gave no
// answer the packages that were read come with a *ScanDegradedError.
//
// A package that choco did not find in any source is listed with its own version
// as the available one, and so is every package of a source that gave no answer.
// Such a line is no update. Reported as one it takes the place of the open update
// on the server, which then counts the installed version as the newest.
func parseChocoOutdated(output []byte) ([]AvailablePatch, error) {
	scanner := newPatchScanner(output)
	patches := []AvailablePatch{}
	sourceFailure := ""
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if sourceFailure == "" && slices.ContainsFunc(chocoSourceFailedMessages, func(m string) bool { return strings.HasPrefix(line, m) }) {
			sourceFailure = strings.TrimSuffix(withoutURLCredentials(line), ":")
		}
		parts := strings.Split(line, "|")
		if len(parts) < 3 {
			continue
		}
		if !validChocoPkgName.MatchString(parts[0]) || parts[1] == parts[2] {
			continue
		}

		patches = append(patches, AvailablePatch{
			ID:          truncatePatchField(parts[0]),
			Title:       truncatePatchField(parts[0]),
			Version:     truncatePatchField(parts[2]),
			Description: truncatePatchDescription("current: " + parts[1]),
		})
		if len(patches) >= patchResultItemLimit {
			break
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("choco outdated parse failed: %w", err)
	}
	if sourceFailure != "" {
		return patches, &ScanDegradedError{Err: fmt.Errorf(
			"a Chocolatey source gave no answer, updates may be missing: %s", truncatePatchField(sourceFailure))}
	}
	return patches, nil
}
