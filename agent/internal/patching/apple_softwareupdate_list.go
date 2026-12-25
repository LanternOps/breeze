package patching

import (
	"errors"
	"fmt"
	"slices"
	"strings"
)

// What one run of `softwareupdate -l` proves.
//
// The exit code says nothing about it: the tool exits with 0 when it could not
// reach its server, and prints the reason in place of a list. An empty list is
// the server's proof that the Mac is up to date, so it counts only when the tool
// says that there is nothing to install.
//
// The sentence for that and the heading of a list are fixed English texts. The
// tool does not translate them, whatever LANG or LC_ALL say. The reason of a
// failure can be in the language of the system, so an output that has neither a
// list nor the sentence is not a result either.

const (
	softwareUpdateNothing     = "no new software"
	softwareUpdateCheckServer = "check that this Mac can reach its software update server"

	// softwareUpdateTailLines is how many of the last lines a message quotes
	// when the output has nothing that is known.
	softwareUpdateTailLines = 3
)

// softwareUpdatePreamble are the lines of a run that say nothing about its result.
var softwareUpdatePreamble = []string{
	"software update tool",
	"finding available software",
	"software update found the following",
}

// softwareUpdateFailures are parts of the sentences with which the tool gives a
// failure, in lower case and with a plain apostrophe: Apple's own for its update
// server, and those of the system for the network.
var softwareUpdateFailures = []string{
	"can't connect to", "cannot connect to", "could not connect to", "couldn't connect to", "unable to connect to",
	"get a response from",
	"can't load data", "cannot load data", "could not load data", "couldn't load data",
	"catalog could not be", "catalog couldn't be",
	"timed out",
	"secure connection", "is not secure", "certificate for this server",
	"could not be completed", "couldn't be completed",
	"not connected to the internet", "appears to be offline",
	"network connection was lost", "hostname could not be found", "bad response from the server",
}

// softwareUpdateOutput is the output of the tool, sorted by what its lines say.
type softwareUpdateOutput struct {
	entries  int      // entries of the list, readable or not
	nothing  bool     // it says that there is nothing to install
	failures []string // lines that give a known failure
	other    []string // everything else but the fixed first lines
}

func readSoftwareUpdateOutput(output []byte) softwareUpdateOutput {
	var out softwareUpdateOutput
	for line := range strings.Lines(string(output)) {
		text := strings.TrimSpace(line)
		lower := strings.ToLower(strings.ReplaceAll(text, "’", "'"))
		contains := func(part string) bool { return strings.Contains(lower, part) }
		switch {
		case text == "", slices.ContainsFunc(softwareUpdatePreamble, contains):
		case strings.HasPrefix(text, "*"):
			out.entries++
		case out.entries > 0 && strings.HasPrefix(line, "\t"):
			// The details of an entry.
		case contains(softwareUpdateNothing):
			out.nothing = true
		case slices.ContainsFunc(softwareUpdateFailures, contains):
			out.failures = append(out.failures, text)
		default:
			out.other = append(out.other, text)
		}
	}
	return out
}

// softwareUpdateListResult turns one run of `softwareupdate -l` into the result
// of a scan. The updates that were listed are returned in any case, with a
// *ScanDegradedError when the list may not be the whole one.
func softwareUpdateListResult(output []byte, runErr error) ([]AvailablePatch, error) {
	if _, exited := commandExitCode(runErr); runErr != nil && !exited {
		return nil, fmt.Errorf("softwareupdate list failed: %w", runErr)
	}
	patches := parseSoftwareUpdateList(output)
	out := readSoftwareUpdateOutput(output)

	var problem string
	switch unreadable := out.entries - len(patches); {
	case len(out.failures) > 0:
		problem = fmt.Sprintf("softwareupdate could not read the whole list of updates, %s: %s",
			softwareUpdateCheckServer, truncatePatchDescription(withoutURLCredentials(strings.Join(out.failures, " "))))
	case unreadable > 0:
		problem = fmt.Sprintf("%d update(s) in the list of softwareupdate could not be read", unreadable)
	case len(patches) > 0 && runErr != nil:
		problem = fmt.Sprintf("softwareupdate listed updates but ended with an error, updates may be missing: %v", runErr)
	case len(patches) > 0, out.nothing:
		return patches, nil
	default:
		problem = fmt.Sprintf("softwareupdate gave neither a list of updates nor the answer that there are none, %s: %s",
			softwareUpdateCheckServer, out.tail(runErr))
	}

	if len(patches) == 0 && (len(out.failures) > 0 || runErr != nil) {
		return nil, errors.New(problem)
	}
	return patches, &ScanDegradedError{Err: errors.New(problem)}
}

// tail is the end of an output that has nothing that is known.
func (o softwareUpdateOutput) tail(runErr error) string {
	lines := o.other[max(0, len(o.other)-softwareUpdateTailLines):]
	text := tailPatchText(withoutURLCredentials(strings.Join(lines, " ")), patchDescriptionLimit)
	if text == "" {
		text = "it printed nothing about them"
	}
	if runErr != nil {
		text = fmt.Sprintf("%v, %s", runErr, text)
	}
	return text
}
