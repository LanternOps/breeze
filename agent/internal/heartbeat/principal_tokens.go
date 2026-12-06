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

// assistPrincipalClaimOverride replaces the installed-build claim in tests.
var assistPrincipalClaimOverride func(*Heartbeat) int

// assistPrincipalProtocolVersion is this beat's assistPrincipalProtocolVersion
// claim, read from the INSTALLED Assist build (never a pending upgrade target).
func (h *Heartbeat) assistPrincipalProtocolVersion() int {
	if assistPrincipalClaimOverride != nil {
		return assistPrincipalClaimOverride(h)
	}
	if h == nil || h.helperMgr == nil {
		return 0
	}
	return assistPrincipalProtocolFor(h.helperMgr.InstalledVersion(), minPrincipalCapableAssistVersion)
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
		h.assistPrincipalProtocolVersion() >= assistPrincipalProtocolCurrent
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
				if id, err := strconv.Atoi(s.WinSessionID); err == nil && id >= 0 {
					owner.winSessionID = &id
				}
			}
			return owner, true
		})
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
	closed     bool
}

type principalTokenManager struct {
	api      principalTokenAPI
	sessions func() []*sessionbroker.Session
	owner    func(*sessionbroker.Session) (principalOwner, bool)
	now      func() time.Time
	// async runs revokes off the caller's goroutine; tests run them inline.
	async func(func())
	stop  <-chan struct{}
	wake  chan struct{}

	startOnce sync.Once

	mu          sync.Mutex
	mintAllowed bool
	states      map[*sessionbroker.Session]*principalSessionState

	// beforeApplyMintForTest runs between a mint's answer and its use.
	beforeApplyMintForTest func()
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
	m.mintAllowed = allowed
	m.mu.Unlock()
	if allowed && m.stop != nil {
		m.startOnce.Do(func() { go m.run(m.stop) })
	}
	m.poke()
}

func (m *principalTokenManager) mintAllowedNow() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.mintAllowed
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
		st.closed = true
		issuance = st.issuanceID
	}
	m.mu.Unlock()
	if issuance != "" {
		m.revokeAsync(issuance, s.SessionID)
	}
}

func (m *principalTokenManager) revokeAsync(issuanceID, sessionID string) {
	m.async(func() {
		ctx, cancel := context.WithTimeout(context.Background(), principalRequestTimeout)
		defer cancel()
		if err := m.api.revokePrincipalToken(ctx, issuanceID); err != nil {
			log.Warn("assist credential revoke failed; it lapses at its expiry",
				"sessionId", sessionID, "issuanceId", issuanceID, "error", err.Error())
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
	return s != nil && shouldPushHelperToken(s.AllowedScopes) && s.PrincipalTokenProtocolVersion() >= 1
}

// reconcile runs one pass: expire, refresh, retry. Mints run one at a time
// on the caller's goroutine with the lock released.
func (m *principalTokenManager) reconcile() {
	now := m.now()
	current := map[*sessionbroker.Session]bool{}
	var due []*sessionbroker.Session
	var expired []*sessionbroker.Session
	var orphaned []string

	sessions := m.sessions()
	m.mu.Lock()
	for _, s := range sessions {
		if !eligibleForPrincipalToken(s) {
			continue
		}
		current[s] = true
		st := m.states[s]
		if st == nil {
			st = &principalSessionState{}
			m.states[s] = st
		}
		if st.hasToken && !now.Before(st.expiresAt) {
			st.hasToken = false
			st.issuanceID = ""
			expired = append(expired, s)
		}
		if !m.mintAllowed || st.inflight {
			continue
		}
		next := st.retryAt
		if st.hasToken && st.refreshAt.After(next) {
			next = st.refreshAt
		}
		if !now.Before(next) {
			st.inflight = true
			due = append(due, s)
		}
	}
	// A session the broker no longer lists is gone even if its close was
	// missed: revoke what it held.
	for s, st := range m.states {
		if !current[s] && !st.inflight {
			delete(m.states, s)
			st.closed = true
			if st.issuanceID != "" {
				orphaned = append(orphaned, st.issuanceID)
			}
		}
	}
	m.mu.Unlock()

	for _, iss := range orphaned {
		m.revokeAsync(iss, "")
	}
	for _, s := range expired {
		m.push(s, ipc.HelperPrincipalToken{})
	}
	for _, s := range due {
		m.mintFor(s)
	}
}

// fail records a failed attempt and schedules the next one.
func (m *principalTokenManager) failLocked(st *principalSessionState, now time.Time) {
	st.inflight = false
	st.failures++
	st.retryAt = now.Add(doublingBackoff(st.failures, principalMintRetryMin, principalMintRetryMax))
}

func (m *principalTokenManager) mintFor(s *sessionbroker.Session) {
	owner, ok := m.owner(s)
	if !ok {
		m.mu.Lock()
		st := m.states[s]
		if st == nil {
			m.mu.Unlock()
			return
		}
		revoke, hadToken := st.issuanceID, st.hasToken
		st.issuanceID, st.ownerKey, st.hasToken = "", "", false
		m.failLocked(st, m.now())
		m.mu.Unlock()
		if revoke != "" {
			m.revokeAsync(revoke, s.SessionID)
		}
		if hadToken {
			m.push(s, ipc.HelperPrincipalToken{})
		}
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), principalRequestTimeout)
	res, err := m.api.mintPrincipalToken(ctx, principalMintRequest{
		PrincipalKey:    owner.key,
		PrincipalKind:   owner.kind,
		DisplayUsername: owner.display,
		WinSessionID:    owner.winSessionID,
	})
	cancel()
	if hook := m.beforeApplyMintForTest; hook != nil {
		hook()
	}
	now := m.now()

	m.mu.Lock()
	st := m.states[s]
	if st == nil || st.closed {
		m.mu.Unlock()
		if err == nil {
			m.revokeAsync(res.IssuanceID, s.SessionID)
		}
		return
	}
	if err != nil {
		m.failLocked(st, now)
		failures := st.failures
		m.mu.Unlock()
		log.Warn("assist credential mint failed; will retry",
			"sessionId", s.SessionID, "failures", failures, "error", err.Error())
		return
	}
	lifetime := res.ExpiresAt.Sub(now)
	if lifetime <= 0 || lifetime > principalTokenTTL {
		lifetime = principalTokenTTL
	}
	replaced, replacedKey := st.issuanceID, st.ownerKey
	st.inflight = false
	st.failures = 0
	st.retryAt = time.Time{}
	st.ownerKey = owner.key
	st.issuanceID = res.IssuanceID
	st.hasToken = true
	st.expiresAt = now.Add(lifetime)
	st.refreshAt = now.Add(lifetime * principalRefreshNumerator / principalRefreshDenominator)
	expiresAt := st.expiresAt
	m.mu.Unlock()

	// The API replaces an owner's earlier credential itself; one for a
	// different owner (the account changed under the session) is revoked here.
	if replaced != "" && replacedKey != owner.key {
		m.revokeAsync(replaced, s.SessionID)
	}
	if !m.push(s, ipc.HelperPrincipalToken{
		Token:       res.Token,
		ExpiresAt:   expiresAt.UTC().Format(time.RFC3339),
		DisplayName: owner.display,
	}) {
		m.mu.Lock()
		if cur := m.states[s]; cur == st {
			st.hasToken, st.issuanceID = false, ""
			m.failLocked(st, now)
		}
		m.mu.Unlock()
		m.revokeAsync(res.IssuanceID, s.SessionID)
	}
}

// push sends a credential frame to the one session it belongs to. On a send
// failure the session is closed so Assist reconnects, as pushHelperToken does.
func (m *principalTokenManager) push(s *sessionbroker.Session, frame ipc.HelperPrincipalToken) bool {
	if err := s.SendNotify("", ipc.TypeHelperPrincipalToken, frame); err != nil {
		log.Warn("failed to push assist credential; closing assist session for reconnect",
			"sessionId", s.SessionID, "error", err.Error())
		if closeErr := s.Close(); closeErr != nil {
			log.Warn("failed to close assist session after credential push failure",
				"sessionId", s.SessionID, "error", closeErr.Error())
		}
		return false
	}
	return true
}

// heartbeatPrincipalAPI calls the agent's assist-credentials routes with the
// agent's current credential.
type heartbeatPrincipalAPI struct{ h *Heartbeat }

var errPrincipalRouteDeferred = errors.New("assist credential route deferred by the server")

func (a heartbeatPrincipalAPI) post(ctx context.Context, url string, body any) (*http.Response, error) {
	if !a.h.loopReady(http.MethodPost, url) {
		return nil, errPrincipalRouteDeferred
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {a.h.authHeader()},
	}
	// No transport retry: the manager's own backoff paces the next attempt.
	resp, err := httputil.Do(ctx, a.h.httpClient(), http.MethodPost, url, raw, headers, httputil.RetryConfig{})
	if err != nil {
		a.h.noteLoopAnswer(http.MethodPost, url, err)
		return nil, err
	}
	return resp, nil
}

func (a heartbeatPrincipalAPI) routeURL(suffix string) string {
	return fmt.Sprintf("%s/api/v1/agents/%s/assist-credentials%s", a.h.serverURL(), a.h.config.AgentID, suffix)
}

// mintRefusalCodes are the API refusal codes worth naming in a log line.
var mintRefusalCodes = map[string]bool{"assist_identity_off": true}

func (a heartbeatPrincipalAPI) mintPrincipalToken(ctx context.Context, req principalMintRequest) (principalMintResult, error) {
	resp, err := a.post(ctx, a.routeURL(""), req)
	if err != nil {
		return principalMintResult{}, err
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, principalResponseMaxBytes))
	if resp.StatusCode != http.StatusCreated {
		var refusal struct {
			Code string `json:"code"`
		}
		if json.Unmarshal(body, &refusal) == nil && mintRefusalCodes[refusal.Code] {
			return principalMintResult{}, fmt.Errorf("assist credential mint refused: HTTP %d %s", resp.StatusCode, refusal.Code)
		}
		return principalMintResult{}, fmt.Errorf("assist credential mint refused: HTTP %d", resp.StatusCode)
	}
	if readErr != nil {
		return principalMintResult{}, errors.New("assist credential mint: response unreadable")
	}
	// Decode errors are not wrapped: their text can quote the response.
	var out struct {
		IssuanceID string `json:"issuanceId"`
		Token      string `json:"token"`
		ExpiresAt  string `json:"expiresAt"`
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	if dec.Decode(&out) != nil {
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
	resp, err := a.post(ctx, a.routeURL("/revoke"), struct {
		IssuanceID string `json:"issuanceId"`
		Reason     string `json:"reason"`
	}{IssuanceID: issuanceID, Reason: "session_ended"})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, principalResponseMaxBytes))
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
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
