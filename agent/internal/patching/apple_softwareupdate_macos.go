package patching

import (
	"errors"
	"fmt"
	"net/http"
	"regexp"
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
//   - The first answer after a failed search can come from that one, even when
//     the servers are back. The next one was right in the lab, so the tool is
//     asked twice.
//   - While a server is blocked every new search is wrong, so they are asked too.

const (
	// appleCatalogServer has the list of everything but macOS.
	appleCatalogServer = "https://swscan.apple.com/"

	appleServerTimeout = 15 * time.Second
)

// macOSUpdateServers are the servers that a search for macOS needs: the first
// has the list of the updates, the second their descriptions and files. Without
// the first, macOS can go by the list it stored at an earlier search.
var macOSUpdateServers = []string{"https://gdmf.apple.com/", "https://updates.cdn-apple.com/"}

// systemProxyOn matches a proxy that is switched on in the output of scutil.
var systemProxyOn = regexp.MustCompile(`(?m)^\s*(HTTPS?|SOCKS|ProxyAutoConfig|ProxyAutoDiscovery)Enable : 1$`)

// offersMacOS reports whether an update of macOS itself is in the list.
func offersMacOS(patches []AvailablePatch) bool {
	return slices.ContainsFunc(patches, func(patch AvailablePatch) bool {
		return strings.HasPrefix(strings.ToLower(strings.TrimSpace(patch.Title)), "macos")
	})
}

// checkNoMacOSUpdate is called with a complete list that has no macOS update. It
// returns the list that counts, with an error when it can lack one.
func (p *AppleSoftwareUpdateProvider) checkNoMacOSUpdate(patches []AvailablePatch) ([]AvailablePatch, error) {
	if server := p.blockedMacOSServer(); server != "" {
		return patches, &ScanDegradedError{Err: fmt.Errorf("softwareupdate lists no macOS update, but this Mac cannot reach %s, "+
			"which the search for one needs. Allow it in the firewall or the web filter", server)}
	}
	again, err := listSoftwareUpdates()
	if err != nil && len(again) == 0 && len(patches) > 0 {
		if _, degraded := errors.AsType[*ScanDegradedError](err); !degraded {
			err = &ScanDegradedError{Err: err}
		}
		return patches, err
	}
	return again, err
}

// blockedMacOSServer is a server for macOS that does not answer while the one
// for everything else does, or "". It is "" as well when the agent can have
// another way to the internet than softwareupdate, because then what the agent
// cannot reach says nothing: with a proxy in the system settings, which only
// softwareupdate uses, or when the server for everything else is silent too.
func (p *AppleSoftwareUpdateProvider) blockedMacOSServer() string {
	if p.answers == nil || usesSystemProxy() {
		return ""
	}
	silent := slices.IndexFunc(macOSUpdateServers, func(server string) bool { return !p.answers(server) })
	if silent < 0 || !p.answers(appleCatalogServer) {
		return ""
	}
	return macOSUpdateServers[silent]
}

// usesSystemProxy reports whether a proxy is set in the system settings.
func usesSystemProxy() bool {
	output, err := commandOutputWithTimeout(swVersTimeout, "scutil", "--proxy")
	return err == nil && systemProxyOn.Match(output)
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
