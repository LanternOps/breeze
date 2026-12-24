package patching

import (
	"fmt"
	"regexp"
	"strings"
)

// validChocoPkgName matches valid Chocolatey package names (alphanumeric, dots, hyphens).
var validChocoPkgName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.\-]{0,127}$`)

// chocoSourceFailedMessage starts the line choco 2 writes for a source that
// gave no answer. It goes on with the other sources and ends with exit code 0.
const chocoSourceFailedMessage = "Unable to connect to source"

// parseChocoOutdated reads the output of `choco outdated -r`: a line
// "name|installed|available|pinned" for each package. When a source gave no
// answer the packages that were read come with a *ScanDegradedError.
func parseChocoOutdated(output []byte) ([]AvailablePatch, error) {
	scanner := newPatchScanner(output)
	patches := []AvailablePatch{}
	sourceFailure := ""
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if sourceFailure == "" && strings.HasPrefix(line, chocoSourceFailedMessage) {
			sourceFailure = strings.TrimSuffix(withoutURLCredentials(line), ":")
		}
		parts := strings.Split(line, "|")
		if len(parts) < 3 {
			continue
		}
		if !validChocoPkgName.MatchString(parts[0]) {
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
