package heartbeat

// Per-person Assist credentials (#13240 W04, Task 18).
//
// The agent asks the API for a short-lived credential bound to the account
// signed in to an Assist session, and hands it to that session only. It does
// so when every one of these holds:
//
//   - the session has the assist scope and advertised
//     principalTokenProtocolVersion >= 1 at auth;
//   - the broker can attest the session's account (OwnerKeyForSession);
//   - the last heartbeat answered assistIdentity.mint, and this agent itself
//     claimed assistPrincipalProtocolVersion 1 (an installed Assist build at
//     or above minPrincipalCapableAssistVersion).
//
// It refreshes at 80 % of the credential's lifetime, revokes the exact
// issuance when the session closes, and tells Assist "no credential now" (an
// empty token) once a credential expires without a successful refresh.
//
// The credential value is never logged, never put in an error and never
// stored: it passes from the mint response straight into the IPC frame.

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
	"sync"
	"time"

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
const minPrincipalCapableAssistVersion = ""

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
	return minPrincipalCapableAssistVersion != "" && h.helperMgr != nil &&
		assistPrincipalProtocolFor(h.helperMgr.InstalledVersion(), minPrincipalCapableAssistVersion) == assistPrincipalProtocolCurrent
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
	ExpiresAt  time.Time
}

// principalTokenAPI is the API side: mint and revoke.
type principalTokenAPI interface {
	mintPrincipalToken(ctx context.Context, req principalMintRequest) (principalMintResult, error)
	revokePrincipalToken(ctx context.Context, issuanceID string) error
}

// principalSessionState is one Assist session's credential bookkeeping. It
// holds the issuance id and timing only, never the credential.
type principalSessionState struct {
	ownerKey   string
	issuanceID string
	hasToken   bool // Assist holds a credential that has not expired
	expiresAt  time.Time
	refreshAt  time.Time
	failures   int
	retryAt    time.Time
	inflight   bool
	delivery   sync.Mutex // orders expiry and refresh frames on this connection
}

type principalTokenManager struct {
	capable  func() bool
	api      principalTokenAPI
	sessions func() []*sessionbroker.Session
	owner    func(*sessionbroker.Session) (principalOwner, bool)
	now      func() time.Time
	// Network work runs outside the heartbeat and broker callbacks.
	async func(func())
	stop  <-chan struct{}
	wake  chan struct{}

	startOnce sync.Once

	mu          sync.Mutex
	mintAllowed bool
	generation  uint64
	states      map[*sessionbroker.Session]*principalSessionState
}

func newPrincipalTokenManager(api principalTokenAPI, sessions func() []*sessionbroker.Session, owner func(*sessionbroker.Session) (principalOwner, bool)) *principalTokenManager {
	return &principalTokenManager{
		api:      api,
		sessions: sessions,
		owner:    owner,
		now:      time.Now,
		async:    func(f func()) { go f() },
		wake:     make(chan struct{}, 1),
		states:   map[*sessionbroker.Session]*principalSessionState{},
	}
}

// setMintAllowed records the heartbeat's decision. The first time minting is
// allowed the manager's loop starts; until then no goroutine runs.
func (m *principalTokenManager) setMintAllowed(allowed bool) {
	m.mu.Lock()
	if m.mintAllowed != allowed {
		m.generation++
	}
	m.mintAllowed = allowed
	m.mu.Unlock()
	if allowed && m.stop != nil {
		m.startOnce.Do(func() { go m.run(m.stop) })
	}
	m.poke()
}

func (m *principalTokenManager) poke() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// sessionAuthenticated asks for a pass soon, so a new Assist session gets its
// credential without waiting for the next tick.
func (m *principalTokenManager) sessionAuthenticated(*sessionbroker.Session) { m.poke() }

// sessionClosed forgets the session and revokes its current issuance.
func (m *principalTokenManager) sessionClosed(s *sessionbroker.Session) {
	if s == nil {
		return
	}
	m.mu.Lock()
	st := m.states[s]
	delete(m.states, s)
	issuance := ""
	if st != nil {
		issuance = st.issuanceID
	}
	m.mu.Unlock()
	m.revokeAsync(issuance)
}

func (m *principalTokenManager) revokeAsync(issuanceID string) {
	if issuanceID == "" {
		return
	}
	m.async(func() {
		ctx, cancel := context.WithTimeout(context.Background(), principalRequestTimeout)
		defer cancel()
		if err := m.api.revokePrincipalToken(ctx, issuanceID); err != nil {
			log.Warn("assist credential revoke failed; issuance will expire")
		}
	})
}

func (m *principalTokenManager) run(stop <-chan struct{}) {
	ticker := time.NewTicker(principalTokenTick)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
		case <-m.wake:
		}
		m.reconcile()
	}
}

func eligibleForPrincipalToken(s *sessionbroker.Session) bool {
	return s != nil && !s.IsClosed() && shouldPushHelperToken(s.AllowedScopes) && s.PrincipalTokenProtocolVersion >= 1
}

// Each connection has at most one mint in flight. A slow directory or server
// lookup for one connection must not delay another connection's expiry.
func (m *principalTokenManager) reconcile() {
	for _, s := range m.sessions() {
		if !eligibleForPrincipalToken(s) {
			continue
		}
		m.mu.Lock()
		st := m.states[s]
		if st == nil && m.mintAllowed && !s.IsClosed() {
			st = &principalSessionState{}
			m.states[s] = st
		}
		m.mu.Unlock()
		if st == nil {
			continue
		}
		st.delivery.Lock()
		m.mu.Lock()
		now := m.now()
		allowed := m.mintAllowed
		generation := m.generation
		clear := st.hasToken && (!allowed || !now.Before(st.expiresAt))
		var revoke string
		if clear {
			if !allowed {
				revoke = st.issuanceID
			}
			st.issuanceID, st.hasToken = "", false
		}
		due := m.states[s] == st && allowed && !st.inflight && !now.Before(st.retryAt) &&
			(!st.hasToken || !now.Before(st.refreshAt))
		if due {
			st.inflight = true
		}
		m.mu.Unlock()
		if clear {
			m.push(s, ipc.HelperPrincipalToken{})
		}
		st.delivery.Unlock()
		m.revokeAsync(revoke)
		if due {
			m.async(func() { m.mintFor(s, st, generation) })
		}
	}
}

func (m *principalTokenManager) failLocked(st *principalSessionState, now time.Time) {
	st.inflight = false
	st.failures++
	st.retryAt = now.Add(doublingBackoff(st.failures, principalMintRetryMin, principalMintRetryMax))
}

func (m *principalTokenManager) mintFor(s *sessionbroker.Session, st *principalSessionState, generation uint64) {
	owner, ok := m.owner(s)
	m.mu.Lock()
	current := m.states[s] == st && m.mintAllowed && m.generation == generation
	m.mu.Unlock()
	if !current || !ok || !m.capable() || s.IsClosed() {
		m.invalidate(s, st)
		return
	}

	// Bind a connection to its first attested account. A changed account
	// needs a newly authenticated connection.
	m.mu.Lock()
	changed := st.ownerKey != "" && st.ownerKey != owner.key
	if !changed {
		st.ownerKey = owner.key
	}
	m.mu.Unlock()
	if changed {
		m.invalidate(s, st)
		_ = s.Close()
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), principalRequestTimeout)
	res, err := m.api.mintPrincipalToken(ctx, principalMintRequest{
		PrincipalKey: owner.key, PrincipalKind: owner.kind,
		DisplayUsername: owner.display, WinSessionID: owner.winSessionID,
	})
	cancel()
	if err != nil {
		m.mu.Lock()
		m.failLocked(st, m.now())
		m.mu.Unlock()
		log.Warn("assist credential mint failed; will retry")
		return
	}
	verified, ok := m.owner(s)
	capable := m.capable()
	st.delivery.Lock()
	m.mu.Lock()
	now := m.now()
	if m.states[s] != st || m.generation != generation || !m.mintAllowed || s.IsClosed() ||
		!ok || verified.key != owner.key || !capable || !res.ExpiresAt.After(now) {
		m.mu.Unlock()
		st.delivery.Unlock()
		m.revokeAsync(res.IssuanceID)
		m.invalidate(s, st)
		return
	}
	lifetime := min(res.ExpiresAt.Sub(now), principalTokenTTL)
	st.inflight, st.hasToken = false, true
	st.failures, st.retryAt = 0, time.Time{}
	st.issuanceID = res.IssuanceID
	st.expiresAt = now.Add(lifetime)
	st.refreshAt = now.Add(lifetime * principalRefreshNumerator / principalRefreshDenominator)
	expiresAt := st.expiresAt
	m.mu.Unlock()
	m.push(s, ipc.HelperPrincipalToken{Token: res.Token, ExpiresAt: expiresAt.UTC().Format(time.RFC3339Nano), DisplayName: verified.display})
	st.delivery.Unlock()
}

// invalidate clears an issuance when attestation or authorization changes.
func (m *principalTokenManager) invalidate(s *sessionbroker.Session, st *principalSessionState) {
	st.delivery.Lock()
	defer st.delivery.Unlock()
	m.mu.Lock()
	if m.states[s] != st {
		m.mu.Unlock()
		return
	}
	issuance := st.issuanceID
	st.issuanceID, st.hasToken = "", false
	m.failLocked(st, m.now())
	m.mu.Unlock()
	if issuance != "" {
		m.revokeAsync(issuance)
		m.push(s, ipc.HelperPrincipalToken{})
	}
}

func (m *principalTokenManager) push(s *sessionbroker.Session, frame ipc.HelperPrincipalToken) {
	if err := s.SendNotify("", ipc.TypeHelperPrincipalToken, frame); err != nil {
		log.Warn("assist credential delivery failed; closing session")
		_ = s.Close()
		m.sessionClosed(s)
	}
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
		return nil, errors.New("assist credential transport failed")
	}
	if delay := httputil.ParseRetryAfter(resp.Header, time.Now()); delay > 0 &&
		(resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable) {
		a.h.noteLoopAnswer(http.MethodPost, target, &httputil.RetryableStatusError{RetryAt: time.Now().Add(delay)})
	}
	return resp, nil
}

func (a heartbeatPrincipalAPI) mintPrincipalToken(ctx context.Context, req principalMintRequest) (principalMintResult, error) {
	resp, err := a.post(ctx, "", req)
	if err != nil {
		return principalMintResult{}, err
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, principalResponseMaxBytes+1))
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
	return principalMintResult{IssuanceID: out.IssuanceID, Token: out.Token, ExpiresAt: expiresAt}, nil
}

func (a heartbeatPrincipalAPI) revokePrincipalToken(ctx context.Context, issuanceID string) error {
	resp, err := a.post(ctx, "/revoke", struct {
		IssuanceID string `json:"issuanceId"`
		Reason     string `json:"reason"`
	}{IssuanceID: issuanceID, Reason: "session_ended"})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, principalResponseMaxBytes))
	if resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("assist credential revoke refused: HTTP %d", resp.StatusCode)
	}
	return nil
}

// printableASCII reports whether v is visible ASCII with no spaces.
func printableASCII(v string) bool {
	for i := 0; i < len(v); i++ {
		if v[i] <= ' ' || v[i] > '~' {
			return false
		}
	}
	return true
}
