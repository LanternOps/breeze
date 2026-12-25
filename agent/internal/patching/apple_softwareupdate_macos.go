package patching

import (
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
)

// Whether a list without a macOS update can be believed.
//
// softwareupdate looks for macOS itself apart from Safari and the tools, on
// other servers. When only that search fails it does not say so: the list has no
// macOS update, or it reads "No new software available." with exit code 0. Seen
// on macOS 15.7 with these servers blocked. The dates in the settings of the
// tool move as after a good search, and the log has no error either.
//
//   - The first answer after a failed search comes from that one, even when the
//     servers are back. The second one is right, so the tool is asked twice.
//   - While the servers are blocked every answer is wrong, so they are asked too.

const (
	// appleCatalogServer has the list of everything but macOS.
	appleCatalogServer = "https://swscan.apple.com/"

	appleServerTimeout = 15 * time.Second
)

// macOSUpdateServers have the list of the macOS updates.
var macOSUpdateServers = []string{"https://updates.cdn-apple.com/", "http://updates-http.cdn-apple.com/"}

// offersMacOS reports whether an update of macOS itself is in the list.
func offersMacOS(patches []AvailablePatch) bool {
	return slices.ContainsFunc(patches, func(patch AvailablePatch) bool {
		return strings.HasPrefix(strings.ToLower(strings.TrimSpace(patch.Title)), "macos")
	})
}

// checkNoMacOSUpdate is called with a complete list that has no macOS update. It
// returns the list that counts, with an error when it can lack one.
func (p *AppleSoftwareUpdateProvider) checkNoMacOSUpdate(patches []AvailablePatch) ([]AvailablePatch, error) {
	if p.macOSServersBlocked() {
		return patches, &ScanDegradedError{Err: errors.New("softwareupdate lists no macOS update, but this Mac cannot reach the server " +
			"with the list of them. Allow updates.cdn-apple.com in the firewall or the web filter")}
	}
	again, err := listSoftwareUpdates()
	if err != nil && len(again) == 0 && len(patches) > 0 {
		return patches, &ScanDegradedError{Err: err}
	}
	return again, err
}

// macOSServersBlocked reports whether none of the servers for macOS answers
// while the one for everything else does. When that one is silent too, the agent
// has another way to the internet than softwareupdate, for example no proxy, and
// what it cannot reach says nothing.
func (p *AppleSoftwareUpdateProvider) macOSServersBlocked() bool {
	return p.answers != nil && !slices.ContainsFunc(macOSUpdateServers, p.answers) && p.answers(appleCatalogServer)
}

// appleServerAnswers reports whether server gives any HTTP answer.
func appleServerAnswers(server string) bool {
	transport := &http.Transport{Proxy: http.ProxyFromEnvironment, DisableKeepAlives: true}
	client := &http.Client{
		Transport: transport,
		Timeout:   appleServerTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	response, err := client.Head(server)
	if err != nil {
		return false
	}
	_ = response.Body.Close()
	return true
}
