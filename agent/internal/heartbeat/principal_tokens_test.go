package heartbeat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// fakePrincipalAPI records mint and revoke calls and answers them.
type fakePrincipalAPI struct {
	mu       sync.Mutex
	mints    []principalMintRequest
	revokes  []string
	failMint error
	n        int
	now      func() time.Time
}

func (f *fakePrincipalAPI) mintPrincipalToken(_ context.Context, req principalMintRequest) (principalMintResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.mints = append(f.mints, req)
	if f.failMint != nil {
		return principalMintResult{}, f.failMint
	}
	f.n++
	return principalMintResult{
		IssuanceID: fmt.Sprintf("iss-%d", f.n),
		Token:      fmt.Sprintf("brz_p_secret-%d", f.n),
		ExpiresAt:  f.now().Add(principalTokenTTL),
	}, nil
}

func (f *fakePrincipalAPI) revokePrincipalToken(_ context.Context, issuanceID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revokes = append(f.revokes, issuanceID)
	return nil
}

func (f *fakePrincipalAPI) mintCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.mints)
}

func (f *fakePrincipalAPI) revoked() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.revokes...)
}

type principalHarness struct {
	m        *principalTokenManager
	api      *fakePrincipalAPI
	clock    time.Time
	sessions []*sessionbroker.Session
	owners   map[*sessionbroker.Session]principalOwner
}

func newPrincipalHarness(t *testing.T) *principalHarness {
	t.Helper()
	h := &principalHarness{
		clock:  time.Date(2026, 12, 6, 9, 0, 0, 0, time.UTC),
		owners: map[*sessionbroker.Session]principalOwner{},
	}
	h.api = &fakePrincipalAPI{now: func() time.Time { return h.clock }}
	h.m = newPrincipalTokenManager(h.api,
		func() []*sessionbroker.Session { return h.sessions },
		func(s *sessionbroker.Session) (principalOwner, bool) {
			o, ok := h.owners[s]
			return o, ok
		})
	h.m.now = func() time.Time { return h.clock }
	h.m.async = func(f func()) { f() }
	return h
}

// addSession connects an Assist session that advertised the given principal
// protocol and is owned by key (key "" = no attestable owner).
func (h *principalHarness) addSession(t *testing.T, id string, protocol int, key string) helperTokenSession {
	t.Helper()
	s := newHelperTokenSession(t, id, []string{ipc.ScopeAssist})
	s.session.ApplyPrincipalTokenAuthForTest(ipc.HelperRoleAssist, ipc.AuthRequest{PrincipalTokenProtocolVersion: protocol})
	h.sessions = append(h.sessions, s.session)
	if key != "" {
		h.owners[s.session] = principalOwner{key: key, kind: "linux_uid", display: "person-" + id}
	}
	return s
}

func (h *principalHarness) advance(d time.Duration) {
	h.clock = h.clock.Add(d)
	h.m.reconcile()
}

// awaitPrincipalFrame reads one frame from the client peer. ok is false when
// no frame arrived before the deadline.
func awaitPrincipalFrame(t *testing.T, c *ipc.Conn) (ipc.HelperPrincipalToken, bool) {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	env, err := c.Recv()
	if err != nil {
		return ipc.HelperPrincipalToken{}, false
	}
	if env.Type != ipc.TypeHelperPrincipalToken {
		t.Fatalf("unexpected frame type %q", env.Type)
	}
	var tok ipc.HelperPrincipalToken
	if err := json.Unmarshal(env.Payload, &tok); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	return tok, true
}

func TestPrincipalTokens_MintsOnlyWhenHeartbeatAllows(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "lin:1000:e1")

	h.m.sessionAuthenticated(a.session)
	h.m.reconcile()
	if n := h.api.mintCount(); n != 0 {
		t.Fatalf("minted %d before the heartbeat allowed it", n)
	}
	if _, got := awaitPrincipalFrame(t, a.client); got {
		t.Fatal("a frame was pushed before the heartbeat allowed minting")
	}

	h.m.setMintAllowed(true)
	h.m.reconcile()
	if n := h.api.mintCount(); n != 1 {
		t.Fatalf("mints = %d, want 1", n)
	}
	tok, got := awaitPrincipalFrame(t, a.client)
	if !got || tok.Token != "brz_p_secret-1" || tok.DisplayName != "person-a" || tok.ExpiresAt == "" {
		t.Fatalf("frame = %+v (got %v)", tok, got)
	}
	if req := h.api.mints[0]; req.PrincipalKey != "lin:1000:e1" || req.PrincipalKind != "linux_uid" {
		t.Fatalf("mint request = %+v", req)
	}
	// A live credential is not minted again on the next pass.
	h.advance(time.Minute)
	if n := h.api.mintCount(); n != 1 {
		t.Fatalf("mints = %d after a quiet pass, want 1", n)
	}
}

func TestPrincipalTokens_NeverMintsForASessionThatDidNotAdvertise(t *testing.T) {
	h := newPrincipalHarness(t)
	old := h.addSession(t, "old", 0, "lin:1000:e1")
	// A non-assist session that somehow carries the flag is not eligible either.
	user := newHelperTokenSession(t, "user", []string{"notify", "run_as_user"})
	user.session.ApplyPrincipalTokenAuthForTest(ipc.HelperRoleAssist, ipc.AuthRequest{PrincipalTokenProtocolVersion: 1})
	h.sessions = append(h.sessions, user.session)
	h.owners[user.session] = principalOwner{key: "lin:1001:e2", kind: "linux_uid"}
	// And an advertising session without an attestable owner.
	anon := h.addSession(t, "anon", 1, "")

	h.m.setMintAllowed(true)
	h.advance(time.Minute)
	if n := h.api.mintCount(); n != 0 {
		t.Fatalf("minted %d for ineligible sessions", n)
	}
	for _, c := range []*ipc.Conn{old.client, user.client, anon.client} {
		if _, got := awaitPrincipalFrame(t, c); got {
			t.Fatal("an ineligible session received a frame")
		}
	}
}

func TestPrincipalTokens_RefreshAt80PercentTTL(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "lin:1000:e1")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	awaitPrincipalFrame(t, a.client)

	h.advance(47*time.Minute + 59*time.Second)
	if n := h.api.mintCount(); n != 1 {
		t.Fatalf("refreshed early: mints = %d", n)
	}
	h.advance(time.Second) // 48 min = 80 % of 60
	if n := h.api.mintCount(); n != 2 {
		t.Fatalf("mints = %d at 80%% of the TTL, want 2", n)
	}
	tok, got := awaitPrincipalFrame(t, a.client)
	if !got || tok.Token != "brz_p_secret-2" {
		t.Fatalf("refreshed frame = %+v", tok)
	}
	// Same owner: the server replaces the earlier credential itself, so the
	// agent revokes nothing.
	if r := h.api.revoked(); len(r) != 0 {
		t.Fatalf("revoked %v on a same-owner refresh", r)
	}
}

func TestPrincipalTokens_RevokeOnSessionClose(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "lin:1000:e1")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	awaitPrincipalFrame(t, a.client)

	h.sessions = nil
	h.m.sessionClosed(a.session)
	if r := h.api.revoked(); len(r) != 1 {
		t.Fatalf("revokes = %v, want one", r)
	}
	// The closed session is forgotten: nothing more is minted or revoked.
	h.advance(time.Hour)
	if n, r := h.api.mintCount(), h.api.revoked(); n != 1 || len(r) != 1 {
		t.Fatalf("after close: mints=%d revokes=%v", n, r)
	}
}

func TestPrincipalTokens_RevokeSendsTheIssuanceID(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "lin:1000:e1")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	h.advance(48 * time.Minute) // refresh: iss-2 replaces iss-1
	awaitPrincipalFrame(t, a.client)
	awaitPrincipalFrame(t, a.client)

	h.m.sessionClosed(a.session)
	if r := h.api.revoked(); len(r) != 1 || r[0] != "iss-2" {
		t.Fatalf("revokes = %v, want [iss-2] (the current issuance only)", r)
	}
}

func TestPrincipalTokens_PushedOnlyToOwningSession(t *testing.T) {
	h := newPrincipalHarness(t)
	alice := h.addSession(t, "alice", 1, "lin:1000:e1")
	bob := h.addSession(t, "bob", 1, "lin:1001:e2")
	h.m.setMintAllowed(true)
	h.m.reconcile()

	if n := h.api.mintCount(); n != 2 {
		t.Fatalf("mints = %d, want one per owner", n)
	}
	tokenFor := map[string]string{}
	for i, req := range h.api.mints {
		tokenFor[req.PrincipalKey] = fmt.Sprintf("brz_p_secret-%d", i+1)
	}
	at, ok1 := awaitPrincipalFrame(t, alice.client)
	bt, ok2 := awaitPrincipalFrame(t, bob.client)
	if !ok1 || !ok2 {
		t.Fatal("each session should get exactly its own frame")
	}
	if at.Token != tokenFor["lin:1000:e1"] || bt.Token != tokenFor["lin:1001:e2"] || at.Token == bt.Token {
		t.Fatalf("alice got %q, bob got %q, minted %v", at.Token, bt.Token, tokenFor)
	}
	if _, extra := awaitPrincipalFrame(t, alice.client); extra {
		t.Fatal("alice received a second frame (another person's credential?)")
	}
	if _, extra := awaitPrincipalFrame(t, bob.client); extra {
		t.Fatal("bob received a second frame (another person's credential?)")
	}
}

func TestPrincipalTokens_PushesEmptyTokenAfterExpiryWhenMintFails(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "lin:1000:e1")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	awaitPrincipalFrame(t, a.client)

	h.api.failMint = errors.New("status 503")
	h.advance(48 * time.Minute) // refresh fails
	if _, got := awaitPrincipalFrame(t, a.client); got {
		t.Fatal("a failed refresh must not push anything while the credential is still live")
	}
	h.advance(11*time.Minute + 59*time.Second) // 59:59, still live
	if _, got := awaitPrincipalFrame(t, a.client); got {
		t.Fatal("pushed before expiry")
	}
	h.advance(time.Second) // 60:00, expired
	tok, got := awaitPrincipalFrame(t, a.client)
	if !got || tok.Token != "" {
		t.Fatalf("want one empty-token frame at expiry, got %+v (%v)", tok, got)
	}
	h.advance(10 * time.Minute)
	if _, got := awaitPrincipalFrame(t, a.client); got {
		t.Fatal("the empty token is pushed once, not on every pass")
	}
	// Recovery: the next successful mint delivers a credential again.
	h.api.failMint = nil
	h.advance(5 * time.Minute)
	if tok, got := awaitPrincipalFrame(t, a.client); !got || tok.Token == "" {
		t.Fatalf("after recovery got %+v (%v)", tok, got)
	}
}

func TestPrincipalTokens_RetryBackoffDoublesToFiveMinutes(t *testing.T) {
	h := newPrincipalHarness(t)
	h.addSession(t, "a", 1, "lin:1000:e1")
	h.api.failMint = errors.New("status 503")
	h.m.setMintAllowed(true)
	h.m.reconcile() // attempt 1 at t0
	want := []time.Duration{10 * time.Second, 20 * time.Second, 40 * time.Second, 80 * time.Second, 160 * time.Second, 5 * time.Minute, 5 * time.Minute}
	for i, gap := range want {
		before := h.api.mintCount()
		h.advance(gap - time.Second)
		if h.api.mintCount() != before {
			t.Fatalf("retry %d came before %v", i+1, gap)
		}
		h.advance(time.Second)
		if h.api.mintCount() != before+1 {
			t.Fatalf("retry %d did not come at %v", i+1, gap)
		}
	}
}

func TestPrincipalTokens_StopsWhenOwnerNoLongerAttested(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "win:S-1-5-21-1-2-3-1001")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	awaitPrincipalFrame(t, a.client)

	delete(h.owners, a.session) // e.g. the session left the console
	h.advance(48 * time.Minute) // checked again when the refresh is due
	if r := h.api.revoked(); len(r) != 1 || r[0] != "iss-1" {
		t.Fatalf("revokes = %v, want [iss-1]", r)
	}
	if tok, got := awaitPrincipalFrame(t, a.client); !got || tok.Token != "" {
		t.Fatalf("want an empty-token frame, got %+v (%v)", tok, got)
	}
	h.advance(time.Hour)
	if n := h.api.mintCount(); n != 1 {
		t.Fatalf("minted %d for an unattested session", n)
	}
}

func TestPrincipalTokens_MintFinishingAfterCloseIsRevoked(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "lin:1000:e1")
	h.m.setMintAllowed(true)
	// The session closes while its mint is in flight.
	h.m.beforeApplyMintForTest = func() { h.m.sessionClosed(a.session) }
	h.m.reconcile()
	if r := h.api.revoked(); len(r) != 1 || r[0] != "iss-1" {
		t.Fatalf("revokes = %v, want the orphaned [iss-1]", r)
	}
	if _, got := awaitPrincipalFrame(t, a.client); got {
		t.Fatal("a closed session must not receive the credential")
	}
}

func TestPrincipalTokens_NeverMintsWhileAssistClaimIsZero(t *testing.T) {
	h := newPrincipalHarness(t)
	hb := &Heartbeat{principalTokens: h.m} // no helper manager: claim 0
	hb.applyAssistIdentity(&HeartbeatResponse{AssistIdentity: &AssistIdentityDirective{Mint: true}})
	if h.m.mintAllowedNow() {
		t.Fatal("a server mint directive must not enable minting while this agent claims protocol 0")
	}
}

func TestPrincipalTokens_HeartbeatDirectiveTogglesMinting(t *testing.T) {
	h := newPrincipalHarness(t)
	hb := &Heartbeat{principalTokens: h.m}
	assistPrincipalClaimOverride = func(*Heartbeat) int { return 1 }
	t.Cleanup(func() { assistPrincipalClaimOverride = nil })
	hb.applyAssistIdentity(&HeartbeatResponse{AssistIdentity: &AssistIdentityDirective{Mint: true}})
	if !h.m.mintAllowedNow() {
		t.Fatal("mint directive with a claim of 1 should allow minting")
	}
	hb.applyAssistIdentity(&HeartbeatResponse{})
	if h.m.mintAllowedNow() {
		t.Fatal("a beat without the block must stop minting")
	}
	hb.applyAssistIdentity(&HeartbeatResponse{AssistIdentity: &AssistIdentityDirective{Mint: false}})
	if h.m.mintAllowedNow() {
		t.Fatal("mint:false must stop minting")
	}
	(&Heartbeat{}).applyAssistIdentity(&HeartbeatResponse{}) // no manager: no panic
}

func TestCapabilities_ClaimsAssistPrincipalOnlyWithACapableAssistBuild(t *testing.T) {
	cases := []struct {
		installed, min string
		want           int
	}{
		{"99.0.0", "", 0},          // no capable build named yet
		{"", "2.0.0", 0},           // Assist not installed
		{"garbage", "2.0.0", 0},    // unreadable version
		{"1.9.9", "2.0.0", 0},      // older than the first capable build
		{"2.0.0-rc.1", "2.0.0", 0}, // a pre-release of it is older
		{"2.0.0", "2.0.0", 1},
		{"v2.1.0", "2.0.0", 1},
		{"2.0.0", "not-a-version", 0},
	}
	for _, tc := range cases {
		if got := assistPrincipalProtocolFor(tc.installed, tc.min); got != tc.want {
			t.Errorf("assistPrincipalProtocolFor(%q, %q) = %d, want %d", tc.installed, tc.min, got, tc.want)
		}
	}
	// Today no Assist build can hold the credential: the claim is 0 whatever
	// is installed, and the compiled set never carries it.
	if minPrincipalCapableAssistVersion != "" {
		t.Fatalf("minPrincipalCapableAssistVersion = %q; set it only with the Assist build that holds the credential", minPrincipalCapableAssistVersion)
	}
	if v := (&Heartbeat{}).assistPrincipalProtocolVersion(); v != 0 {
		t.Fatalf("claim without a helper manager = %d", v)
	}
	if v := compiledSecurityCapabilities().AssistPrincipalProtocolVersion; v != 0 {
		t.Fatalf("compiled capabilities claim %d; the claim depends on the installed Assist build", v)
	}
	raw, _ := json.Marshal(SecurityCapabilities{})
	if strings.Contains(string(raw), "assistPrincipalProtocolVersion") {
		t.Fatalf("a 0 claim must be omitted: %s", raw)
	}
	raw, _ = json.Marshal(SecurityCapabilities{AssistPrincipalProtocolVersion: 1})
	if !strings.Contains(string(raw), `"assistPrincipalProtocolVersion":1`) {
		t.Fatalf("a 1 claim must be sent: %s", raw)
	}
}

func TestHeartbeatResponse_DecodesAssistIdentity(t *testing.T) {
	var resp HeartbeatResponse
	if err := json.Unmarshal([]byte(`{"assistIdentity":{"mint":true}}`), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.AssistIdentity == nil || !resp.AssistIdentity.Mint {
		t.Fatalf("got %+v", resp.AssistIdentity)
	}
}

// principalTestServer serves the mint and revoke routes and records requests.
type principalTestServer struct {
	srv        *httptest.Server
	mu         sync.Mutex
	paths      []string
	auths      []string
	bodies     []string
	mintStatus int
	mintBody   string
}

func newPrincipalTestServer(t *testing.T) *principalTestServer {
	p := &principalTestServer{mintStatus: http.StatusCreated}
	p.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		p.mu.Lock()
		p.paths = append(p.paths, r.Method+" "+r.URL.Path)
		p.auths = append(p.auths, r.Header.Get("Authorization"))
		p.bodies = append(p.bodies, string(body))
		status, respBody := p.mintStatus, p.mintBody
		p.mu.Unlock()
		if strings.HasSuffix(r.URL.Path, "/revoke") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(respBody))
	}))
	t.Cleanup(p.srv.Close)
	return p
}

func principalTestHeartbeat(serverURL string) *Heartbeat {
	return newRecoveryMarkerTestHeartbeat(&config.Config{AgentID: "agent-1", ServerURL: serverURL, AuthToken: "brz_agent_current"})
}

const leakToken = "brz_p_SUPERSECRETVALUE0123456789"

func TestPrincipalAPI_MintAndRevokeWireFormat(t *testing.T) {
	p := newPrincipalTestServer(t)
	expires := time.Now().Add(time.Hour).UTC().Truncate(time.Second)
	p.mintBody = fmt.Sprintf(`{"issuanceId":"iss-9","token":%q,"expiresAt":%q}`, leakToken, expires.Format(time.RFC3339))
	api := heartbeatPrincipalAPI{h: principalTestHeartbeat(p.srv.URL)}

	win := 2
	res, err := api.mintPrincipalToken(context.Background(), principalMintRequest{
		PrincipalKey: "win:S-1-5-21-1-2-3-1001", PrincipalKind: "windows_sid", DisplayUsername: "CONTOSO\\alice", WinSessionID: &win,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.IssuanceID != "iss-9" || res.Token != leakToken || !res.ExpiresAt.Equal(expires) {
		t.Fatalf("result = %+v", res)
	}
	if err := api.revokePrincipalToken(context.Background(), "iss-9"); err != nil {
		t.Fatal(err)
	}
	if p.paths[0] != "POST /api/v1/agents/agent-1/assist-credentials" || p.paths[1] != "POST /api/v1/agents/agent-1/assist-credentials/revoke" {
		t.Fatalf("paths = %v", p.paths)
	}
	for _, a := range p.auths {
		if a != "Bearer brz_agent_current" {
			t.Fatalf("authorization = %q, want the agent's current credential", a)
		}
	}
	var mintBody map[string]any
	_ = json.Unmarshal([]byte(p.bodies[0]), &mintBody)
	if mintBody["principalKey"] != "win:S-1-5-21-1-2-3-1001" || mintBody["principalKind"] != "windows_sid" ||
		mintBody["displayUsername"] != "CONTOSO\\alice" || mintBody["winSessionId"] != float64(2) {
		t.Fatalf("mint body = %s", p.bodies[0])
	}
	var revokeBody map[string]any
	_ = json.Unmarshal([]byte(p.bodies[1]), &revokeBody)
	if revokeBody["issuanceId"] != "iss-9" || revokeBody["reason"] != "session_ended" || len(revokeBody) != 2 {
		t.Fatalf("revoke body = %s", p.bodies[1])
	}
}

// TestPrincipalTokens_TokenNeverInLogsOrErrors drives every failure the mint
// path has, with the credential in the server's answer, and greps the
// formatted errors and the log output for it.
func TestPrincipalTokens_TokenNeverInLogsOrErrors(t *testing.T) {
	var logs bytes.Buffer
	logging.Init("text", "debug", &logs)
	t.Cleanup(func() { logging.Init("text", "info", nil) })

	p := newPrincipalTestServer(t)
	api := heartbeatPrincipalAPI{h: principalTestHeartbeat(p.srv.URL)}
	future := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	answers := []struct {
		status int
		body   string
	}{
		{http.StatusForbidden, fmt.Sprintf(`{"code":"assist_identity_off","token":%q}`, leakToken)},
		{http.StatusInternalServerError, leakToken},
		{http.StatusCreated, fmt.Sprintf(`{"issuanceId":"iss-1","token":%q,"expiresAt":"not-a-time"}`, leakToken)},
		{http.StatusCreated, fmt.Sprintf(`{"issuanceId":"","token":%q,"expiresAt":%q}`, leakToken, future)},
		{http.StatusCreated, fmt.Sprintf(`{"issuanceId":"iss-1","token":%q,"expiresAt":%q}`, "not_prefixed_"+leakToken, future)},
		{http.StatusCreated, fmt.Sprintf(`{"issuanceId":"iss-1","token":%q,"expiresAt":%q`, leakToken, future)}, // truncated JSON
		{http.StatusCreated, fmt.Sprintf(`{"issuanceId":"iss-1","token":["%s"],"expiresAt":%q}`, leakToken, future)},
	}
	var errs []string
	for _, a := range answers {
		p.mu.Lock()
		p.mintStatus, p.mintBody = a.status, a.body
		p.mu.Unlock()
		_, err := api.mintPrincipalToken(context.Background(), principalMintRequest{PrincipalKey: "lin:1000:e", PrincipalKind: "linux_uid"})
		if err == nil {
			t.Fatalf("answer %d %q: want an error", a.status, a.body)
		}
		errs = append(errs, err.Error(), fmt.Sprintf("%+v", err), fmt.Sprintf("%#v", err))
	}

	// And the manager path, success then failures, with errors logged.
	h := newPrincipalHarness(t)
	h.m.api = api
	sess := h.addSession(t, "a", 1, "lin:1000:e1")
	p.mu.Lock()
	p.mintStatus, p.mintBody = http.StatusCreated, fmt.Sprintf(`{"issuanceId":"iss-1","token":%q,"expiresAt":%q}`, leakToken, future)
	p.mu.Unlock()
	h.m.setMintAllowed(true)
	h.m.reconcile()
	if tok, got := awaitPrincipalFrame(t, sess.client); !got || tok.Token != leakToken {
		t.Fatalf("the credential should reach Assist over IPC, got %+v", tok)
	}
	p.mu.Lock()
	p.mintStatus, p.mintBody = http.StatusInternalServerError, leakToken
	p.mu.Unlock()
	h.advance(48 * time.Minute)
	h.m.sessionClosed(sess.session)

	for _, e := range errs {
		if strings.Contains(e, "SUPERSECRETVALUE") {
			t.Fatalf("an error carries the credential: %s", e)
		}
	}
	if strings.Contains(logs.String(), "SUPERSECRETVALUE") {
		t.Fatalf("the log carries the credential:\n%s", logs.String())
	}
	if !strings.Contains(logs.String(), "assist credential") {
		t.Fatalf("expected the failures to be logged at all; log:\n%s", logs.String())
	}
}
