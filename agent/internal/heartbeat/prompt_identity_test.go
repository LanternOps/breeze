package heartbeat

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/inbox"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/parked"
	"github.com/breeze-rmm/agent/internal/prompthost"
	"github.com/breeze-rmm/agent/internal/promptidentity"
	"github.com/breeze-rmm/agent/internal/promptkinds"
	"github.com/breeze-rmm/agent/internal/tunnel"
)

const (
	hbScopeA = "bad7313391508e4129c338752b2cc809"
	hbScopeB = "0f1e2d3c4b5a69788796a5b4c3d2e1f0"
	// The 1x1 PNG of fixtures/prompt-host/branding_sync.set.json.
	hbLogoSha = "c96253573225f1fa2044af43896a96056903b359eed7af9fad90bd626127ba99"
	hbLogoB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQj18LAAHMASx1OSTTAAAAAElFTkSuQmCC"
)

func promptIdentityBeat(t *testing.T) []byte {
	t.Helper()
	h := &Heartbeat{}
	raw, err := json.Marshal(HeartbeatPayload{SecurityCapabilities: h.securityCapabilitiesForBeat()})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestCapabilityAdvertised(t *testing.T) {
	raw := promptIdentityBeat(t)
	var beat struct {
		SecurityCapabilities map[string]any `json:"securityCapabilities"`
	}
	if err := json.Unmarshal(raw, &beat); err != nil {
		t.Fatal(err)
	}
	caps := beat.SecurityCapabilities
	if caps["promptIdentityProtocolVersion"] != float64(1) || caps["promptIdentitySupportVersion"] != float64(1) || caps["promptIdentityTrayIconVersion"] != float64(1) {
		t.Fatalf("unexpected heartbeat capabilities: %s", raw)
	}
}

func TestLegacyAPIReturnsBasePromptIdentity(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var beat struct {
			SecurityCapabilities struct {
				Version int `json:"promptIdentityProtocolVersion"`
			} `json:"securityCapabilities"`
		}
		if err := json.NewDecoder(r.Body).Decode(&beat); err != nil {
			t.Fatal(err)
		}
		var response HeartbeatResponse
		if beat.SecurityCapabilities.Version == 1 {
			response.PromptIdentity = identityBlock(hbScopeA)
		}
		if err := json.NewEncoder(w).Encode(response); err != nil {
			t.Fatal(err)
		}
	})
	raw := promptIdentityBeat(t)
	resp := httptest.NewRecorder()
	handler.ServeHTTP(resp, httptest.NewRequest(http.MethodPost, "/heartbeat", bytes.NewReader(raw)))
	var response HeartbeatResponse
	if err := json.NewDecoder(resp.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(response.PromptIdentity, identityBlock(hbScopeA)) {
		t.Fatalf("legacy API omitted base branding: %s", response.PromptIdentity)
	}
}

// identityHeartbeat is a heartbeat with an identity cache, a prompt list
// and a server that serves the fixture logo.
func identityHeartbeat(t *testing.T, logo func(w http.ResponseWriter, r *http.Request)) (*Heartbeat, string, *atomic.Int32) {
	t.Helper()
	return brandingHeartbeat(t, "logo", logo)
}

func brandingHeartbeat(t *testing.T, asset string, handler http.HandlerFunc) (*Heartbeat, string, *atomic.Int32) {
	t.Helper()
	var logoCalls atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/agents/", func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/prompt-identity/"+asset) {
			http.NotFound(w, r)
			return
		}
		logoCalls.Add(1)
		handler(w, r)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	h, _ := newRotationTestHeartbeat(t, srv.URL)
	h.tunnelMgr = &tunnel.Manager{}
	dir := t.TempDir()
	st, err := inbox.Open(filepath.Join(dir, promptInboxFile), inbox.PromptOptions())
	if err != nil {
		t.Fatal(err)
	}
	h.promptListStore = st
	h.initPromptIdentity(dir)
	orig := startPromptAssetFetch
	startPromptAssetFetch = func(f func()) { f() }
	t.Cleanup(func() { startPromptAssetFetch = orig })
	return h, dir, &logoCalls
}

func fixtureLogoHandler(t *testing.T) func(w http.ResponseWriter, r *http.Request) {
	png, err := base64.StdEncoding.DecodeString(hbLogoB64)
	if err != nil {
		t.Fatal(err)
	}
	return fixtureAssetHandler(hbLogoSha, png)
}

func fixtureAssetHandler(sha string, png []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("sha256") != sha || r.Header.Get("Authorization") == "" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(png)
	}
}

func identityBlock(scope string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"state":"set","scopeId":%q,"partnerName":"Example IT Services","primaryColor":"#1F5FAD","logo":{"sha256":%q,"mime":"image/png","bytes":69}}`, scope, hbLogoSha))
}

func putPromptEntry(t *testing.T, st *inbox.Store, id, scope string) {
	t.Helper()
	if err := st.Put(inbox.Entry{ID: id, Source: inbox.SourcePrompt, OwnerKey: "win:S-1-5-21-1001", ScopeID: scope, ExpiresAt: time.Now().Add(time.Hour), Payload: json.RawMessage(`{}`)}, time.Now()); err != nil {
		t.Fatal(err)
	}
}

// snapshotRollback observes, from a step that runs later in
// processHeartbeatResponse, what the identity and the list looked like.
type snapshotRollback struct {
	fakeRollbackController
	h       *Heartbeat
	scope   string
	entries int
}

func (s *snapshotRollback) Acknowledge(id string) error {
	if cur, ok := s.h.promptIdentity.Current(); ok {
		s.scope = cur.ScopeID
	}
	s.entries = len(s.h.promptListStore.Pending("win:S-1-5-21-1001", time.Now()))
	return s.fakeRollbackController.Acknowledge(id)
}

func TestScopeChangePurgesPromptEntriesFirst(t *testing.T) {
	h, _, _ := identityHeartbeat(t, fixtureLogoHandler(t))
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: identityBlock(hbScopeA)})
	putPromptEntry(t, h.promptListStore, "old-1#win:S-1-5-21-1001", hbScopeA)
	putPromptEntry(t, h.promptListStore, "old-2#win:S-1-5-21-1001", hbScopeA)
	putPromptEntry(t, h.promptListStore, "generic#win:S-1-5-21-1001", "")

	snap := &snapshotRollback{h: h}
	h.rollbackController = snap
	h.processHeartbeatResponse(&HeartbeatResponse{
		PromptIdentity:                    identityBlock(hbScopeB),
		AcknowledgedRollbackObservationID: "obs-1",
	})
	if snap.acknowledged != "obs-1" {
		t.Fatal("the later response step did not run")
	}
	if snap.scope != hbScopeB || snap.entries != 1 {
		t.Fatalf("when the rest of the response ran: scope=%s entries=%d; want the new scope and the old entries purged", snap.scope, snap.entries)
	}
	left := h.promptListStore.Pending("win:S-1-5-21-1001", time.Now())
	if len(left) != 1 || left[0].ScopeID != "" {
		t.Fatalf("entries left = %+v", left)
	}
}

func TestHeartbeatIdentityAbsentMalformedAndLogo(t *testing.T) {
	h, dir, calls := identityHeartbeat(t, fixtureLogoHandler(t))

	// A set block stores the identity and fetches the logo.
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: identityBlock(hbScopeA)})
	cur, ok := h.promptIdentity.Current()
	if !ok || cur.ScopeID != hbScopeA || cur.PartnerName != "Example IT Services" {
		t.Fatalf("identity = %+v %v", cur, ok)
	}
	if cur.Logo == nil || cur.Logo.Sha256 != hbLogoSha || calls.Load() != 1 {
		t.Fatalf("logo = %+v after %d fetches", cur.Logo, calls.Load())
	}
	if _, err := os.Stat(filepath.Join(dir, promptidentity.DirName, promptidentity.LogoFile)); err != nil {
		t.Fatalf("logo.bin: %v", err)
	}
	// The same logo is not fetched again.
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: identityBlock(hbScopeA)})
	if calls.Load() != 1 {
		t.Fatalf("logo fetched %d times", calls.Load())
	}

	// A malformed block does not break the response, and keeps the identity.
	var resp HeartbeatResponse
	raw := []byte(`{"commands":[],"promptIdentity":{"state":5},"promptHost":{"enabledKinds":["notice.info"]}}`)
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatalf("a malformed promptIdentity failed the whole response: %v", err)
	}
	if got := enabledPromptKinds(&resp); len(got) != 1 {
		t.Fatalf("rest of the response lost: %v", got)
	}
	h.processHeartbeatResponse(&resp)
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: json.RawMessage(`{"state":"set","scopeId":"NOT-HEX"}`)})
	if cur, ok := h.promptIdentity.Current(); !ok || cur.ScopeID != hbScopeA {
		t.Fatalf("malformed block clobbered the identity: %+v %v", cur, ok)
	}

	// Absent keeps.
	h.processHeartbeatResponse(&HeartbeatResponse{})
	if _, ok := h.promptIdentity.Current(); !ok {
		t.Fatal("absent block dropped the identity")
	}
	// cleared deletes.
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: json.RawMessage(`{"state":"cleared"}`)})
	if _, ok := h.promptIdentity.Current(); ok {
		t.Fatal("cleared kept the identity")
	}
}

func TestHeartbeatLogoFailureKeepsLastKnownAndBacksOff(t *testing.T) {
	serveBad := atomic.Bool{}
	good := fixtureLogoHandler(t)
	h, _, calls := identityHeartbeat(t, func(w http.ResponseWriter, r *http.Request) {
		if serveBad.Load() {
			_, _ = w.Write([]byte("\x89PNG\r\n\x1a\nnot the announced logo"))
			return
		}
		good(w, r)
	})
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: identityBlock(hbScopeA)})

	// A new sha is announced; the server's bytes do not match it.
	serveBad.Store(true)
	newSha := strings.Repeat("ab", 32)
	block := json.RawMessage(fmt.Sprintf(`{"state":"set","scopeId":%q,"partnerName":"Example IT Services","logo":{"sha256":%q,"mime":"image/png","bytes":20}}`, hbScopeA, newSha))
	before := calls.Load()
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: block})
	if calls.Load() != before+1 {
		t.Fatal("new logo sha was not fetched")
	}
	cur, _ := h.promptIdentity.Current()
	if cur.Logo == nil || cur.Logo.Sha256 != hbLogoSha {
		t.Fatalf("last-known logo lost: %+v", cur.Logo)
	}
	// The next heartbeat does not hammer the server for the same bad sha.
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: block})
	if calls.Load() != before+1 {
		t.Fatalf("bad logo refetched immediately (%d fetches)", calls.Load()-before)
	}
}

// openPromptProbe observes, from a step that runs later in
// processHeartbeatResponse, whether a prompt was still open in the host.
type openPromptProbe struct {
	fakeRollbackController
	h        *Heartbeat
	promptID string
	open     bool
	ran      bool
}

func (s *openPromptProbe) Acknowledge(id string) error {
	s.ran = true
	s.open = s.h.promptHost.IsOpen(s.promptID)
	return s.fakeRollbackController.Acknowledge(id)
}

// W03 follow-up (#10190 W04): a scope change closes the old scope's prompts
// that are still open in the prompt host — not only their persisted list
// entries — before anything else from that heartbeat applies, with the
// agent close reason withdrawn (the old MSP no longer asks anything of this
// device). A prompt of the new scope stays.
func TestScopeChangeClosesOpenPromptsBeforeAnythingElse(t *testing.T) {
	h, _, _ := identityHeartbeat(t, fixtureLogoHandler(t))
	probe := noticeProbe(t, "dana", 501, true)
	broker := newTestBrokerWithSessions(t, probe.session)
	h.sessionBroker = broker
	h.promptHost = prompthost.New(prompthost.Deps{Broker: prompthost.NewBrokerDirectory(broker), Inbox: &inbox.PromptInbox{Store: h.promptListStore}, Identity: h.promptIdentity})
	promptkinds.Register(h.promptHost)
	// Every response carries the kill switch: an absent block means off.
	noticeOn := &PromptHostSettings{EnabledKinds: []string{"notice.info"}}

	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: identityBlock(hbScopeA), PromptHost: noticeOn})
	h.notifySafeModeReboot(10)
	eventually(t, func() bool { return len(envelopesOf(probe, ipc.TypePromptShow)) == 1 }, "the notice under scope A")
	show := decodeShow(t, envelopesOf(probe, ipc.TypePromptShow)[0])
	if show.IdentityRef == nil || show.IdentityRef.ScopeID != hbScopeA {
		t.Fatalf("the notice must carry the identity it was created with: %+v", show.IdentityRef)
	}
	if !h.promptHost.IsOpen(show.PromptID) {
		t.Fatal("notice not open")
	}

	snap := &openPromptProbe{h: h, promptID: show.PromptID}
	h.rollbackController = snap
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: identityBlock(hbScopeB), AcknowledgedRollbackObservationID: "obs-1", PromptHost: noticeOn})
	if !snap.ran {
		t.Fatal("the later response step did not run")
	}
	if snap.open {
		t.Fatal("the old scope's prompt was still open when the rest of the response ran")
	}
	eventually(t, func() bool { return len(envelopesOf(probe, ipc.TypePromptClose)) == 1 }, "the prompt_close")
	var c ipc.PromptClose
	if err := json.Unmarshal(envelopesOf(probe, ipc.TypePromptClose)[0].Payload, &c); err != nil {
		t.Fatal(err)
	}
	if c.PromptID != show.PromptID || c.Reason != ipc.PromptCloseWithdrawn {
		t.Fatalf("close = %+v, want withdrawn for %s", c, show.PromptID)
	}
	if left := h.promptListStore.Pending(prompthost.Owner{UID: 501}.PrincipalKey(), time.Now()); len(left) != 0 {
		t.Fatalf("the closed prompt's list entry survived: %+v", left)
	}

	// A notice created under the new scope is untouched by a later change
	// back to the same scope (no change, no close).
	h.notifySafeModeReboot(20)
	eventually(t, func() bool { return len(envelopesOf(probe, ipc.TypePromptShow)) == 2 }, "the notice under scope B")
	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: identityBlock(hbScopeB), PromptHost: noticeOn})
	time.Sleep(50 * time.Millisecond)
	if n := len(envelopesOf(probe, ipc.TypePromptClose)); n != 1 {
		t.Fatalf("an unchanged scope closed prompts (%d closes)", n)
	}
}

// #8318 D-1a: a parked beat may carry the identity block, but the logo route
// is refused while parked, so the logo is fetched on the first full beat.
func TestPromptLogoWaitsForAssignmentWhileParked(t *testing.T) {
	h, _, logoCalls := identityHeartbeat(t, fixtureLogoHandler(t))
	st := parked.New()
	h.SetParkedState(st)
	prev := startParkedResume
	startParkedResume = func(*Heartbeat, []startupTask) {}
	t.Cleanup(func() { startParkedResume = prev })

	h.processHeartbeatResponse(&HeartbeatResponse{Parked: true, PromptIdentity: identityBlock(hbScopeA)})
	h.processHeartbeatResponse(&HeartbeatResponse{Parked: true, PromptIdentity: identityBlock(hbScopeA)})
	if n := logoCalls.Load(); n != 0 {
		t.Fatalf("logo requests while parked = %d, want 0", n)
	}

	h.processHeartbeatResponse(&HeartbeatResponse{PromptIdentity: identityBlock(hbScopeA)})
	if n := logoCalls.Load(); n != 1 {
		t.Fatalf("logo requests after assignment = %d, want 1", n)
	}
}

func trayBlock(data []byte, size int) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"state":"set","scopeId":%q,"partnerName":"Example IT","trayIcon":{"sha256":"%x","bytes":%d}}`, hbScopeA, sha256.Sum256(data), size))
}

func trayIconFixture(t *testing.T) promptidentity.TrayIcon {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "shared", "src", "fixtures", "prompt-host", "v3", "branding_sync.tray_icon.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct{ TrayIcon promptidentity.TrayIcon }
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture.TrayIcon
}

func TestStore_FetchTrayIcon_VerifiesSha256AndPngMagic(t *testing.T) {
	icon := trayIconFixture(t)
	png := icon.Data
	served := png
	var announced []byte
	h, dir, calls := brandingHeartbeat(t, "tray-icon", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" || r.URL.Query().Get("sha256") != fmt.Sprintf("%x", sha256.Sum256(announced)) {
			http.Error(w, "expected authenticated digest request", http.StatusForbidden)
			return
		}
		_, _ = w.Write(served)
	})
	announced = png
	h.applyPromptIdentity(&HeartbeatResponse{PromptIdentity: trayBlock(png, len(png))})
	path := filepath.Join(dir, "branding", "tray.bin")
	checkLastGood := func(t *testing.T) {
		t.Helper()
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, png) {
			t.Fatalf("last verified tray icon = %x, err = %v", got, err)
		}
	}
	checkLastGood(t)
	replacement := bytes.Clone(png)
	replacement[len(replacement)-1] ^= 1
	oversizedDimensions := bytes.Clone(png)
	binary.BigEndian.PutUint32(oversizedDimensions[16:20], 1025)
	binary.BigEndian.PutUint32(oversizedDimensions[20:24], 1025)
	big := make([]byte, 65_537)
	copy(big, png)
	for _, tc := range []struct {
		name               string
		announcement, body []byte
		size               int
	}{
		{"digest", replacement, png, len(png)},
		{"PNG signature", []byte("GIF89a"), []byte("GIF89a"), 6},
		{"byte cap", big, big, 65_536},
		{"dimension cap", oversizedDimensions, oversizedDimensions, len(oversizedDimensions)},
		{"announced size", append(bytes.Clone(png), 2), append(bytes.Clone(png), 2), len(png)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			announced, served = tc.announcement, tc.body
			block := trayBlock(announced, tc.size)
			before := calls.Load()
			h.applyPromptIdentity(&HeartbeatResponse{PromptIdentity: block})
			h.applyPromptIdentity(&HeartbeatResponse{PromptIdentity: block})
			if calls.Load() != before+1 {
				t.Fatalf("fetch attempts = %d, want 1", calls.Load()-before)
			}
			checkLastGood(t)
		})
	}
}

func observeTrayIconSyncs(t *testing.T, h *Heartbeat) *helperProbe {
	t.Helper()
	probe := newHelperProbe(t, ipc.HelperRoleAssist, "dana", "501", []string{ipc.ScopePrompt})
	probe.session.ApplyPromptAuthForTest(ipc.HelperRoleAssist, ipc.AuthRequest{PromptProtocolVersion: 1, PromptKinds: []string{"notice.info@1"}, PromptIdentityProtocolVersion: 3})
	broker := newTestBrokerWithSessions(t, probe.session)
	h.promptHost = prompthost.New(prompthost.Deps{Broker: prompthost.NewBrokerDirectory(broker), Identity: h.promptIdentity})
	return probe
}

func TestStore_ClearsTrayIconWhenBlockOmitsIt(t *testing.T) {
	icon := trayIconFixture(t)
	png := icon.Data
	h, dir, calls := brandingHeartbeat(t, "tray-icon", fixtureAssetHandler(icon.Sha256, png))
	probe := observeTrayIconSyncs(t, h)
	h.applyPromptIdentity(&HeartbeatResponse{PromptIdentity: trayBlock(png, len(png))})
	h.applyPromptIdentity(&HeartbeatResponse{})
	path := filepath.Join(dir, "branding", "tray.bin")
	if _, err := os.Stat(path); err != nil || calls.Load() != 1 {
		t.Fatalf("cached tray icon: %v, requests %d", err, calls.Load())
	}
	h.applyPromptIdentity(&HeartbeatResponse{PromptIdentity: json.RawMessage(fmt.Sprintf(`{"state":"set","scopeId":%q,"partnerName":"Example IT"}`, hbScopeA))})
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("after removal: %v", err)
	}
	eventually(t, func() bool { return len(envelopesOf(probe, ipc.TypePromptBrandingSync)) == 3 }, "sync after tray icon removal")
	frames := envelopesOf(probe, ipc.TypePromptBrandingSync)
	var set, removed ipc.PromptBrandingSync
	if err := json.Unmarshal(frames[1].Payload, &set); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(frames[2].Payload, &removed); err != nil {
		t.Fatal(err)
	}
	if set.TrayIcon == nil || set.TrayIcon.Sha256 != icon.Sha256 || removed.TrayIcon != nil || removed.PartnerName != "Example IT" {
		t.Fatalf("branding frames before and after removal: %s, %s", frames[1].Payload, frames[2].Payload)
	}
}

func TestVerifiedTrayIconSurvivesMetadataWriteFailure(t *testing.T) {
	icon := trayIconFixture(t)
	png := icon.Data
	var partial string
	h, dir, _ := brandingHeartbeat(t, "tray-icon", func(w http.ResponseWriter, r *http.Request) {
		// Force only the post-download metadata write to fail.
		if err := os.Mkdir(partial, 0o755); err != nil {
			t.Error(err)
		}
		if err := os.WriteFile(filepath.Join(partial, "occupied"), []byte("test"), 0o644); err != nil {
			t.Error(err)
		}
		fixtureAssetHandler(icon.Sha256, png)(w, r)
	})
	partial = filepath.Join(dir, "branding", "identity.json.partial")
	probe := observeTrayIconSyncs(t, h)
	h.applyPromptIdentity(&HeartbeatResponse{PromptIdentity: trayBlock(png, len(png))})
	// One sync applies the announced identity and one publishes the downloaded image.
	eventually(t, func() bool { return len(envelopesOf(probe, ipc.TypePromptBrandingSync)) == 2 }, "sync after verified tray icon download")
	frames := envelopesOf(probe, ipc.TypePromptBrandingSync)
	var branding ipc.PromptBrandingSync
	if err := json.Unmarshal(frames[1].Payload, &branding); err != nil || branding.TrayIcon == nil || branding.TrayIcon.Data != base64.StdEncoding.EncodeToString(png) {
		t.Fatalf("verified icon in sync = %+v, err = %v", branding.TrayIcon, err)
	}
	if err := os.RemoveAll(partial); err != nil {
		t.Fatal(err)
	}
	h.applyPromptIdentity(&HeartbeatResponse{})
	if id, _ := promptidentity.Open(dir, promptidentity.Options{}).Current(); id.TrayIcon == nil {
		t.Fatal("metadata retry did not persist the verified icon")
	}
}
