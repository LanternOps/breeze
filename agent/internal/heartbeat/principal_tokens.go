package heartbeat

// Per-person Assist credentials (#13240 W04, Task 18).
//
// HTTPS mint/revoke and heartbeat capability negotiation. Owner-scoped
// in-memory issuance and connection lifecycle live in principal_manager.go.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"golang.org/x/mod/semver"

	"github.com/breeze-rmm/agent/internal/httputil"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
	"github.com/breeze-rmm/agent/internal/versionpolicy"
)

const (
	// principalTokenTTL is the API's credential lifetime; a longer answer is
	// clamped to it.
	principalTokenTTL = 60 * time.Minute
	// principalRefreshNumerator/Denominator: refresh at 80 % of the lifetime.
	principalRefreshNumerator   = 8
	principalRefreshDenominator = 10
	principalMintRetryMin       = 10 * time.Second
	principalMintRetryMax       = 5 * time.Minute
	principalTokenTick          = 5 * time.Second
	principalRequestTimeout     = 30 * time.Second
	principalTokenPrefix        = "brz_p_"
	principalTokenMaxLen        = 512
	principalIssuanceIDMaxLen   = 64
	principalResponseMaxBytes   = 16 << 10

	// assistPrincipalProtocolCurrent is the capability this agent claims
	// once the installed Assist build can hold the credential.
	assistPrincipalProtocolCurrent = 1
)

// minPrincipalCapableAssistVersion is the first Assist build that holds the
// per-person credential (Task 19). Empty means no such build exists yet, so
// the agent claims assistPrincipalProtocolVersion 0 whatever is installed and
// nothing is minted. The API stamps enforcement on the first beat that claims
// 1, and that stamp is never cleared, so set this only together with the
// Assist release that contains Task 19.
const minPrincipalCapableAssistVersion = "0.132.0"

// assistPrincipalProtocolFor is the claim for an installed Assist version:
// 1 when it is a valid SemVer at or above minCapable, else 0.
func assistPrincipalProtocolFor(installed, minCapable string) int {
	if strings.TrimSpace(minCapable) == "" {
		return 0
	}
	floor, ok := versionpolicy.Normalize(minCapable)
	if !ok {
		return 0
	}
	have, ok := versionpolicy.Normalize(installed)
	if !ok {
		return 0
	}
	if semver.Compare(have, floor) < 0 {
		return 0
	}
	return assistPrincipalProtocolCurrent
}

func (h *Heartbeat) hasPrincipalCapableAssist() bool {
	return h.hasPrincipalCapableAssistAt(minPrincipalCapableAssistVersion)
}

func (h *Heartbeat) hasPrincipalCapableAssistAt(minimum string) bool {
	return minimum != "" && h.helperMgr != nil &&
		assistPrincipalProtocolFor(h.helperMgr.TrustedInstalledVersion(), minimum) == assistPrincipalProtocolCurrent
}

// AssistIdentityDirective is HeartbeatResponse.assistIdentity: whether this
// device may mint per-person credentials now. The API sends it only to an
// agent that claimed assistPrincipalProtocolVersion 1.
type AssistIdentityDirective struct {
	Mint bool `json:"mint"`
}

// applyAssistIdentity hands the beat's mint decision to the credential
// manager. A beat without the block stops minting, and so does a directive
// that reaches an agent which did not claim the protocol.
func (h *Heartbeat) applyAssistIdentity(response *HeartbeatResponse) {
	if h == nil || h.principalTokens == nil || response == nil {
		return
	}
	allowed := response.AssistIdentity != nil && response.AssistIdentity.Mint &&
		h.principalTokens.capable()
	h.principalTokens.setMintAllowed(allowed)
}

// newHeartbeatPrincipalTokens builds the manager for a heartbeat with a
// session broker.
func (h *Heartbeat) newHeartbeatPrincipalTokens() *principalTokenManager {
	broker := h.sessionBroker
	m := newPrincipalTokenManager(heartbeatPrincipalAPI{h: h},
		func() []*sessionbroker.Session { return broker.SessionsWithScope(ipc.ScopeAssist) },
		func(s *sessionbroker.Session) (principalOwner, bool) {
			key, kind, display, ok := broker.OwnerKeyForSession(s)
			if !ok {
				return principalOwner{}, false
			}
			owner := principalOwner{key: key, kind: kind, display: display}
			if kind == sessionbroker.OwnerKindWindowsSID && s.WinSessionVerified {
				id, err := strconv.Atoi(s.WinSessionID)
				if err != nil || id <= 0 {
					return principalOwner{}, false
				}
				owner.winSessionID = &id
			}
			return owner, true
		})
	m.capable = h.hasPrincipalCapableAssist
	m.stop = h.stopChan
	return m
}

// principalOwner is an attested account for a session.
type principalOwner struct {
	key          string
	kind         string
	display      string
	winSessionID *int
}

type principalMintRequest struct {
	PrincipalKey    string `json:"principalKey"`
	PrincipalKind   string `json:"principalKind"`
	DisplayUsername string `json:"displayUsername,omitempty"`
	WinSessionID    *int   `json:"winSessionId,omitempty"`
}

type principalMintResult struct {
	IssuanceID string
	Token      string
	Lifetime   time.Duration
}

// principalTokenAPI is the API side: mint and revoke.
type principalTokenAPI interface {
	mintPrincipalToken(ctx context.Context, req principalMintRequest) (principalMintResult, error)
	revokePrincipalToken(ctx context.Context, issuanceID string) error
}

// heartbeatPrincipalAPI calls the agent's assist-credentials routes with the
// agent's current credential.
type heartbeatPrincipalAPI struct{ h *Heartbeat }

func (a heartbeatPrincipalAPI) post(ctx context.Context, suffix string, body any) (*http.Response, error) {
	target := a.h.agentRouteURL("assist-credentials" + suffix)
	u, err := url.Parse(target)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("assist credential route requires HTTPS")
	}
	if !a.h.loopReady(http.MethodPost, target) {
		return nil, a.h.deferredErr()
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, errors.New("invalid assist credential request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(raw))
	if err != nil {
		return nil, errors.New("invalid assist credential route")
	}
	req.Header.Set("Authorization", a.h.authHeader())
	req.Header.Set("Content-Type", "application/json")
	client := *a.h.httpClient()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		// The transport error is not wrapped: its text can quote the request.
		return nil, fmt.Errorf("%w: transport failed", errPrincipalServerUnavailable)
	}
	if delay := httputil.ParseRetryAfter(resp.Header, time.Now()); delay > 0 &&
		(resp.StatusCode == http.StatusServiceUnavailable || suffix != "" && resp.StatusCode == http.StatusTooManyRequests) {
		a.h.noteLoopAnswer(http.MethodPost, target, &httputil.RetryableStatusError{RetryAt: time.Now().Add(delay)})
	}
	return resp, nil
}

var errAssistIdentityOff = errors.New("assist credential mint disabled")

// errPrincipalServerUnavailable means that no answer came from the API itself:
// the connection failed, or a proxy in front of it answered for it. Such an
// attempt is retried with the usual backoff but uses no hourly budget (#14414).
// An answer that was lost on its way back can still count at the API, which
// allows six per person and hour and then answers 429 with a wait.
var errPrincipalServerUnavailable = errors.New("assist credential server unavailable")

// A negative delay selects the next rolling-window slot. A valid zero delay
// leaves the agent's failure backoff, interval and rolling budgets in force.
type principalRateLimit struct{ delay time.Duration }

func (*principalRateLimit) Error() string { return "assist credential mint refused: HTTP 429" }

func principalRateLimitFrom(h http.Header) *principalRateLimit {
	value := strings.TrimSpace(h.Get("Retry-After"))
	if seconds, err := strconv.ParseUint(value, 10, 64); err == nil {
		const maxSeconds = uint64(principalRateWindow / time.Second)
		return &principalRateLimit{delay: time.Duration(min(seconds, maxSeconds)) * time.Second}
	}
	retry, err := http.ParseTime(value)
	if err != nil {
		return &principalRateLimit{delay: -1}
	}
	serverNow, err := http.ParseTime(h.Get("Date"))
	if err != nil {
		serverNow = time.Now()
	}
	return &principalRateLimit{delay: min(principalRateWindow, max(0, retry.Sub(serverNow)))}
}

// The API string validator measures UTF-16 code units. Slice only between
// complete Unicode characters, including supplementary characters.
func principalDisplayName(name string) string {
	units := 0
	for i, r := range name {
		units += utf16.RuneLen(r)
		if units > 256 {
			return name[:i]
		}
	}
	return name
}

func (a heartbeatPrincipalAPI) mintPrincipalToken(ctx context.Context, req principalMintRequest) (principalMintResult, error) {
	req.DisplayUsername = principalDisplayName(req.DisplayUsername)
	resp, err := a.post(ctx, "", req)
	if err != nil {
		return principalMintResult{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, principalResponseMaxBytes+1))
	if resp.StatusCode == http.StatusTooManyRequests {
		return principalMintResult{}, principalRateLimitFrom(resp.Header)
	}
	if resp.StatusCode == http.StatusForbidden && readErr == nil && len(body) <= principalResponseMaxBytes {
		var denied struct {
			Code string `json:"code"`
		}
		if json.Unmarshal(body, &denied) == nil && denied.Code == "assist_identity_off" {
			return principalMintResult{}, errAssistIdentityOff
		}
	}
	switch resp.StatusCode {
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout,
		// Cloudflare's own errors for a server that it cannot reach or that
		// does not answer it.
		520, 521, 522, 523, 524, 530:
		return principalMintResult{}, fmt.Errorf("%w: HTTP %d", errPrincipalServerUnavailable, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusCreated {
		return principalMintResult{}, fmt.Errorf("assist credential mint refused: HTTP %d", resp.StatusCode)
	}
	if readErr != nil || len(body) > principalResponseMaxBytes {
		return principalMintResult{}, errors.New("assist credential mint: response unreadable")
	}
	// Decode errors are not wrapped: their text can quote the response.
	var out struct {
		IssuanceID string `json:"issuanceId"`
		Token      string `json:"token"`
		ExpiresAt  string `json:"expiresAt"`
	}
	if json.Unmarshal(body, &out) != nil {
		return principalMintResult{}, errors.New("assist credential mint: malformed response")
	}
	if out.IssuanceID == "" || len(out.IssuanceID) > principalIssuanceIDMaxLen || !printableASCII(out.IssuanceID) {
		return principalMintResult{}, errors.New("assist credential mint: bad issuance id")
	}
	if !strings.HasPrefix(out.Token, principalTokenPrefix) || len(out.Token) > principalTokenMaxLen ||
		len(out.Token) == len(principalTokenPrefix) || !printableASCII(out.Token) {
		return principalMintResult{}, errors.New("assist credential mint: bad credential format")
	}
	expiresAt, err := time.Parse(time.RFC3339, out.ExpiresAt)
	if err != nil {
		return principalMintResult{}, errors.New("assist credential mint: bad expiry")
	}
	lifetime := principalTokenTTL
	if serverNow, err := http.ParseTime(resp.Header.Get("Date")); err == nil {
		lifetime = min(lifetime, expiresAt.Sub(serverNow))
	}
	return principalMintResult{IssuanceID: out.IssuanceID, Token: out.Token, Lifetime: lifetime}, nil
}

func (a heartbeatPrincipalAPI) revokePrincipalToken(ctx context.Context, issuanceID string) error {
	resp, err := a.post(ctx, "/revoke", struct {
		IssuanceID string `json:"issuanceId"`
		Reason     string `json:"reason"`
	}{IssuanceID: issuanceID, Reason: "session_ended"})
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, principalResponseMaxBytes))
	if resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("assist credential revoke refused: HTTP %d", resp.StatusCode)
	}
	return nil
}

// printableASCII reports whether v is visible ASCII with no spaces.
func printableASCII(v string) bool {
	for i := range len(v) {
		if v[i] <= ' ' || v[i] > '~' {
			return false
		}
	}
	return true
}
