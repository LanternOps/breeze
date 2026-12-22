package sim

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	gws "github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/heartbeat"
	"github.com/breeze-rmm/agent/internal/httputil"
	agentws "github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/pkg/api"
)

// fakeAPI is just enough of the Breeze API for the simulator's tests: bearer
// auth, enrollment, the steady-state routes, the agent WebSocket, admin login
// and command dispatch. Every request is counted by RouteKey.
type fakeAPI struct {
	srv *httptest.Server

	mu          sync.Mutex
	counts      map[string]int
	crawlPaths  []string // raw request paths that keyed to RouteCrawlConfig
	crawlStatus int      // crawl-config answer; 0 = 404 (module not loaded)
	crawlBody   string   // body of a 200 crawl-config answer
	// unifiCollectors is how many collector configs unifi-collectors returns;
	// unifiHint adds configUpdate.unifi_collectors_assigned=true to heartbeats.
	unifiCollectors int
	unifiHint       bool
	tokens          map[string]string // agentId -> bearer token
	devices         map[string]string // deviceId -> agentId
	sockets         map[string]*fakeSocket
	pending         map[string][]heartbeat.Command // agentId -> commands for the next heartbeat response
	results         map[string]string              // commandId -> "ws" | "http"
	pongCount       int
	// failResults is how many command_result frames the socket answers with a
	// RESULT_PROCESSING_FAILED error frame (#3530) instead of an ack; -1 = all.
	// resultFrames counts every command_result frame received, per command id.
	failResults  int
	failCode     string // error code of a refused result; default RESULT_PROCESSING_FAILED
	resultFrames map[string]int
	enroll429    int
	rejectWS     bool
	pingEvery    time.Duration
	nextAgent    int
	// holdHeartbeat, when set, blocks every heartbeat until it is closed.
	holdHeartbeat chan struct{}
	// The row a command with no result reads as; "" = sent.
	unansweredStatus   string
	unansweredTimedOut bool
	refuseLogin        bool
	rowFailures        []int // statuses answered to the next row reads
	lostAnswers        int   // dispatches committed, never delivered, answered 502
	created            []string
	createdFor         map[string]string // commandId -> deviceId
	lastDispatch       time.Time
	// Command reconcile. capabilities go into the welcome; announced holds the
	// session header of every upgrade and heartbeat, per agent and transport.
	capabilities []string
	announced    map[string][]string
	frames       map[string]int // frames received, by type
	resultStatus map[string]string
	resultError  map[string]string
	refuseREST   int    // status answered to a REST result; 0 = accept
	refusal      string // and its error text
	holdUpgrade  chan struct{}
	swallow      int  // socket results that vanish: not recorded, not answered; -1 = all
	ackOnly      bool // results are acknowledged and not recorded
	reconcile    *reconciler
	notReceived  map[string]bool // rows ended as not_received
	hellos       map[string]*agentws.ReconcileHello
	// /metrics/scrape: 401 unless "Bearer scrapeToken", else scrapeBody.
	scrapeToken, scrapeBody string
}

func (f *fakeAPI) setScrape(token, body string) {
	f.mu.Lock()
	f.scrapeToken, f.scrapeBody = token, body
	f.mu.Unlock()
}

type fakeSocket struct {
	mu   sync.Mutex
	conn *gws.Conn

	agentID, session string
	closed           bool              // under fakeAPI.mu
	asked            map[string]string // outstanding reconcile requests: id -> store id of the hello
}

func (s *fakeSocket) write(v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conn.WriteJSON(v)
}

var fakeUpgrader = gws.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

func newFakeAPI(t *testing.T) *fakeAPI {
	t.Helper()
	f := &fakeAPI{counts: map[string]int{}, tokens: map[string]string{}, devices: map[string]string{},
		sockets: map[string]*fakeSocket{}, pending: map[string][]heartbeat.Command{}, results: map[string]string{},
		announced: map[string][]string{}, frames: map[string]int{}, resultStatus: map[string]string{}, resultError: map[string]string{},
		notReceived: map[string]bool{}, hellos: map[string]*agentws.ReconcileHello{}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(func() { f.dropSockets(); f.srv.Close() })
	return f
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// pathSegment returns segment i of /api/v1/<...>: 3 is the agent or device id.
func pathSegment(path string, i int) string {
	segs := strings.Split(strings.Trim(path, "/"), "/")
	if i < len(segs) {
		return segs[i]
	}
	return ""
}

func (f *fakeAPI) serve(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/metrics/scrape" { // not agent traffic: never counted
		f.mu.Lock()
		tok, body := f.scrapeToken, f.scrapeBody
		f.mu.Unlock()
		if tok == "" || r.Header.Get("Authorization") != "Bearer "+tok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		_, _ = io.WriteString(w, body)
		return
	}
	route := RouteKey(r.Method, r.URL.Path)
	f.mu.Lock()
	f.counts[route]++
	if route == RouteCrawlConfig {
		f.crawlPaths = append(f.crawlPaths, r.URL.Path)
	}
	f.mu.Unlock()
	switch {
	case route == RouteEnroll:
		f.enroll(w, r)
	case route == "POST /auth/login":
		f.mu.Lock()
		refuse := f.refuseLogin
		f.mu.Unlock()
		if refuse {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		// The real API answers a login that carries no auth-binding cookie with
		// 428 auth_binding_rotation_required plus Set-Cookie; the client must
		// retry with the cookie (found against a live stack, not in the plan).
		if _, err := r.Cookie("breeze_binding"); err != nil {
			http.SetCookie(w, &http.Cookie{Name: "breeze_binding", Value: "b1", Path: "/"})
			writeJSON(w, http.StatusPreconditionRequired, map[string]any{"reason": "auth_binding_rotation_required"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"tokens": map[string]string{"accessToken": "admin-jwt"}})
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/devices/"):
		f.commandRow(w, r)
	case strings.HasPrefix(route, "POST /devices/"):
		f.dispatch(w, r)
	case route == RouteCrawlConfig:
		f.mu.Lock()
		status := f.crawlStatus
		f.mu.Unlock()
		if status == 0 {
			http.NotFound(w, r) // workspace module not loaded
			return
		}
		if status == http.StatusOK {
			f.mu.Lock()
			body := f.crawlBody
			f.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = io.WriteString(w, body)
			return
		}
		writeJSON(w, status, map[string]any{"error": "crawl-config test answer"})
	case route == RouteWSUpgrade:
		f.upgrade(w, r)
	case !f.authorized(r):
		w.WriteHeader(http.StatusUnauthorized)
	case route == RouteHeartbeat:
		f.heartbeat(w, r)
	case route == RouteUnifi:
		f.mu.Lock()
		n := f.unifiCollectors
		f.mu.Unlock()
		collectors := make([]any, n)
		for i := range collectors {
			collectors[i] = map[string]any{"id": "c"}
		}
		writeJSON(w, http.StatusOK, map[string]any{"collectors": collectors})
	case route == RouteCommandResult:
		var body struct {
			Status string `json:"status"`
			Error  string `json:"error"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.mu.Lock()
		refuse, text := f.refuseREST, f.refusal
		if refuse == 0 && !f.ackOnly {
			f.recordLocked(pathSegment(r.URL.Path, 5), "http", body.Status, body.Error)
		}
		f.mu.Unlock()
		if refuse != 0 {
			writeJSON(w, refuse, map[string]any{"error": text})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"success": true})
	default:
		_, _ = io.Copy(io.Discard, r.Body)
		writeJSON(w, http.StatusOK, map[string]any{"success": true})
	}
}

func (f *fakeAPI) authorized(r *http.Request) bool {
	f.mu.Lock()
	tok, ok := f.tokens[pathSegment(r.URL.Path, 3)]
	f.mu.Unlock()
	return ok && r.Header.Get("Authorization") == "Bearer "+tok
}

func (f *fakeAPI) register() Identity { // caller holds f.mu
	f.nextAgent++
	n := f.nextAgent
	id := Identity{AgentID: fmt.Sprintf("agent-%04d", n), DeviceID: fmt.Sprintf("device-%04d", n),
		AuthToken: fmt.Sprintf("brz_token_%04d", n), OrgID: "org-1", SiteID: "site-1"}
	f.tokens[id.AgentID] = id.AuthToken
	f.devices[id.DeviceID] = id.AgentID
	return id
}

func (f *fakeAPI) enroll(w http.ResponseWriter, r *http.Request) {
	var req api.EnrollRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.EnrollmentKey == "" || req.Hostname == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	f.mu.Lock()
	if f.enroll429 > 0 {
		f.enroll429--
		f.mu.Unlock()
		w.Header().Set("Retry-After", "0")
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	id := f.register()
	f.mu.Unlock()
	writeJSON(w, http.StatusCreated, api.EnrollResponse{AgentID: id.AgentID, AuthToken: id.AuthToken,
		DeviceID: id.DeviceID, OrgID: id.OrgID, SiteID: id.SiteID})
}

func (f *fakeAPI) preEnroll(index int) Identity {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := f.register()
	id.Index = index
	id.Hostname = fmt.Sprintf("agentsim-test00-%05d", index)
	return id
}

func (f *fakeAPI) heartbeat(w http.ResponseWriter, r *http.Request) {
	var p heartbeat.HeartbeatPayload
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil || p.Status == "" || p.AgentVersion == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	agentID := pathSegment(r.URL.Path, 3)
	f.mu.Lock()
	hold := f.holdHeartbeat
	f.mu.Unlock()
	if hold != nil {
		<-hold
	}
	session := r.Header.Get(agentws.AgentSessionHeader)
	f.mu.Lock()
	f.announced["http "+agentID] = append(f.announced["http "+agentID], session)
	cmds := f.pending[agentID]
	delete(f.pending, agentID)
	hint := f.unifiHint
	f.mu.Unlock()
	resp := heartbeat.HeartbeatResponse{Commands: cmds}
	if hint {
		resp.ConfigUpdate = map[string]any{"unifi_collectors_assigned": true}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (f *fakeAPI) upgrade(w http.ResponseWriter, r *http.Request) {
	agentID := pathSegment(r.URL.Path, 3)
	f.mu.Lock()
	tok, ok := f.tokens[agentID]
	reject, ping, hold := f.rejectWS, f.pingEvery, f.holdUpgrade
	f.mu.Unlock()
	if hold != nil {
		<-hold
	}
	if reject || !ok || r.Header.Get("Authorization") != "Bearer "+tok {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	conn, err := fakeUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	sock := &fakeSocket{conn: conn, agentID: agentID, session: r.Header.Get(agentws.AgentSessionHeader), asked: map[string]string{}}
	f.mu.Lock()
	f.announced["ws "+agentID] = append(f.announced["ws "+agentID], sock.session)
	f.sockets[agentID] = sock
	capabilities := f.capabilities
	f.mu.Unlock()
	_ = sock.write(map[string]any{"type": "connected", "agentId": agentID, "capabilities": capabilities})
	done := make(chan struct{})
	if ping > 0 {
		go func() {
			t := time.NewTicker(ping)
			defer t.Stop()
			for {
				select {
				case <-done:
					return
				case <-t.C:
					if sock.write(map[string]any{"type": "ping", "timestamp": time.Now().UnixMilli()}) != nil {
						return
					}
				}
			}
		}()
	}
	go func() {
		defer close(done)
		defer func() { _ = conn.Close(); f.mu.Lock(); sock.closed = true; f.mu.Unlock() }()
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var frame struct {
				Type      string `json:"type"`
				CommandID string `json:"commandId"`
				Status    string `json:"status"`
				Error     string `json:"error"`
			}
			_ = json.Unmarshal(data, &frame)
			f.mu.Lock()
			f.frames[frame.Type]++
			switch frame.Type {
			case "pong":
				f.pongCount++
			case "command_result":
				if f.resultFrames == nil {
					f.resultFrames = map[string]int{}
				}
				f.resultFrames[frame.CommandID]++
				if f.swallow != 0 {
					if f.swallow > 0 {
						f.swallow--
					}
					f.mu.Unlock()
					continue
				}
				if !f.ackOnly {
					f.recordLocked(frame.CommandID, "ws", frame.Status, frame.Error)
				}
			case agentws.ReconcileHelloType:
				var h agentws.ReconcileHello
				_ = json.Unmarshal(data, &h)
				f.hellos[agentID] = &h
				if f.reconcile != nil {
					go f.reconcile.askWhileOpen(sock, h)
				}
			case agentws.ReconcileAnswerType:
				if f.reconcile != nil {
					var a agentws.ReconcileAnswer
					_ = json.Unmarshal(data, &a)
					go f.reconcile.answered(sock, a)
				}
			}
			fail := false
			if frame.Type == "command_result" && f.failResults != 0 {
				fail = true
				if f.failResults > 0 {
					f.failResults--
				}
			}
			f.mu.Unlock()
			if frame.Type == "command_result" {
				if fail {
					code := f.failCodeOrDefault()
					_ = sock.write(map[string]any{"type": "error", "code": code, "messageType": "command_result", "commandId": frame.CommandID})
				} else {
					_ = sock.write(map[string]any{"type": "ack", "commandId": frame.CommandID})
				}
			}
		}
	}()
}

func (f *fakeAPI) dispatch(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer admin-jwt" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	f.mu.Lock()
	agentID, ok := f.devices[pathSegment(r.URL.Path, 3)]
	f.lastDispatch = time.Now()
	cmdID := newID()
	lost := ok && f.lostAnswers > 0
	if ok {
		f.created = append(f.created, cmdID)
		if f.createdFor == nil {
			f.createdFor = map[string]string{}
		}
		f.createdFor[cmdID] = pathSegment(r.URL.Path, 3)
	}
	if lost {
		f.lostAnswers--
		f.unansweredStatus, f.unansweredTimedOut = "failed", true
	}
	f.mu.Unlock()
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if lost {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	if f.pushWS(agentID, cmdID) != nil {
		f.queueHeartbeatCommand(agentID, cmdID)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"id": cmdID})
}

func (f *fakeAPI) pushWS(agentID, commandID string) error {
	f.mu.Lock()
	sock := f.sockets[agentID]
	f.mu.Unlock()
	if sock == nil {
		return fmt.Errorf("no socket for %s", agentID)
	}
	if f.reconcile != nil {
		f.reconcile.deliver(commandID, sock) // recorded before the hand-off
	}
	return sock.write(map[string]any{"id": commandID, "type": "refresh_inventory", "payload": map[string]any{}})
}

// push writes any frame to the agent's socket.
func (f *fakeAPI) push(agentID string, frame any) error {
	f.mu.Lock()
	sock := f.sockets[agentID]
	f.mu.Unlock()
	if sock == nil {
		return fmt.Errorf("no socket for %s", agentID)
	}
	return sock.write(frame)
}

// recordLocked keeps the first result of a command, as the server does.
func (f *fakeAPI) recordLocked(id, via, status, errText string) {
	if f.results[id] == "" {
		f.results[id], f.resultStatus[id], f.resultError[id] = via, status, errText
	}
}

func (f *fakeAPI) queueHeartbeatCommand(agentID, commandID string) {
	f.mu.Lock()
	f.pending[agentID] = append(f.pending[agentID], heartbeat.Command{ID: commandID, Type: "refresh_inventory"})
	f.mu.Unlock()
}

func (f *fakeAPI) dropSockets() {
	f.mu.Lock()
	socks := f.sockets
	f.sockets = map[string]*fakeSocket{}
	f.mu.Unlock()
	for _, s := range socks {
		_ = s.conn.Close()
	}
}

func (f *fakeAPI) count(route string) int { f.mu.Lock(); defer f.mu.Unlock(); return f.counts[route] }
func (f *fakeAPI) crawlConfigPaths() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.crawlPaths)
}
func (f *fakeAPI) result(id string) string { f.mu.Lock(); defer f.mu.Unlock(); return f.results[id] }
func (f *fakeAPI) setFailResults(n int)    { f.mu.Lock(); f.failResults = n; f.mu.Unlock() }
func (f *fakeAPI) resultFrameCount(id string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.resultFrames[id]
}
func (f *fakeAPI) pongs() int                   { f.mu.Lock(); defer f.mu.Unlock(); return f.pongCount }
func (f *fakeAPI) setRejectWS(v bool)           { f.mu.Lock(); f.rejectWS = v; f.mu.Unlock() }
func (f *fakeAPI) setPingEvery(d time.Duration) { f.mu.Lock(); f.pingEvery = d; f.mu.Unlock() }
func (f *fakeAPI) setEnroll429(n int)           { f.mu.Lock(); f.enroll429 = n; f.mu.Unlock() }
func (f *fakeAPI) setHoldHeartbeat(c chan struct{}) {
	f.mu.Lock()
	f.holdHeartbeat = c
	f.mu.Unlock()
}
func (f *fakeAPI) socketFor(agentID string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sockets[agentID] != nil
}

const ms = time.Millisecond

func fastCadence() Cadence {
	return Cadence{Heartbeat: 100 * ms, UnifiPoll: 50 * ms, CrawlConfig: 100 * ms, ProcessSample: 150 * ms,
		Security: 250 * ms, Sessions: 250 * ms, Inventory: 400 * ms, Posture: 400 * ms, EventLogs: 400 * ms, WSPing: 100 * ms}
}

func testConfig(f *fakeAPI, dir string) Config {
	cfg := DefaultConfig()
	cfg.ServerURL = f.srv.URL
	cfg.EnrollmentKey, cfg.EnrollmentSecret = "key", "secret"
	cfg.Cadence = fastCadence()
	cfg.StorePath = filepath.Join(dir, "tokens.json")
	cfg.ReportPath = filepath.Join(dir, "report.json")
	cfg.Retry = httputil.RetryConfig{MaxRetries: 0, InitialDelay: 10 * ms, MaxDelay: 10 * ms, BackoffFactor: 2}
	cfg.RequestTimeout = 2 * time.Second
	cfg.CommandDelay = 5 * ms
	cfg.wsPaceScale = 0.001 // shipped reconnect waits are seconds; tests pace in milliseconds
	return cfg
}

func newTestRecorder() *Recorder {
	now := time.Now()
	return NewRecorder("test", now, now, now.Add(time.Hour))
}

func eventually(t *testing.T, within time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * ms)
	}
	t.Fatal(msg)
}

// sendResultError pushes an unsolicited RESULT_PROCESSING_FAILED frame.
func (f *fakeAPI) sendResultError(agentID, commandID string) {
	f.sendResultErrorCode(agentID, commandID, "RESULT_PROCESSING_FAILED")
}

func (f *fakeAPI) sendResultErrorCode(agentID, commandID, code string) {
	f.mu.Lock()
	sock := f.sockets[agentID]
	f.mu.Unlock()
	if sock != nil {
		_ = sock.write(map[string]any{"type": "error", "code": code, "messageType": "command_result", "commandId": commandID})
	}
}

func (f *fakeAPI) failCodeOrDefault() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failCode == "" {
		return "RESULT_PROCESSING_FAILED"
	}
	return f.failCode
}

func (f *fakeAPI) setFailCode(code string) { f.mu.Lock(); f.failCode = code; f.mu.Unlock() }

// commandRow is GET /devices/:id/commands/:commandId.
func (f *fakeAPI) commandRow(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer admin-jwt" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.rowFailures) > 0 {
		code := f.rowFailures[0]
		f.rowFailures = f.rowFailures[1:]
		w.WriteHeader(code)
		return
	}
	if pathSegment(r.URL.Path, 5) == "" { // GET /devices/:id/commands
		rows := []map[string]any{}
		for _, id := range f.created {
			if f.createdFor[id] == pathSegment(r.URL.Path, 3) {
				rows = append(rows, map[string]any{"id": id, "type": "refresh_inventory", "createdAt": time.Now().UTC()})
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": rows, "pagination": map[string]any{"total": len(rows)}})
		return
	}
	id := pathSegment(r.URL.Path, 5)
	status, result := "completed", map[string]any{"status": f.resultStatus[id], "error": f.resultError[id]}
	switch {
	case f.resultStatus[id] == "failed":
		status = "failed"
	case f.notReceived[id]:
		status, result = "failed", map[string]any{"status": notReceived}
	case f.results[id] == "":
		status, result = f.unansweredStatus, nil
		if status == "" {
			status = "sent"
		}
		if f.unansweredTimedOut {
			result = map[string]any{"status": "timeout", "timedOutBy": "server"}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"id": id, "status": status, "result": result}})
}

func (f *fakeAPI) setUnansweredRow(status string, timedOut bool) {
	f.mu.Lock()
	f.unansweredStatus, f.unansweredTimedOut = status, timedOut
	f.mu.Unlock()
}

func (f *fakeAPI) setRowFailures(codes ...int)  { f.mu.Lock(); f.rowFailures = codes; f.mu.Unlock() }
func (f *fakeAPI) setLostDispatchAnswers(n int) { f.mu.Lock(); f.lostAnswers = n; f.mu.Unlock() }

func (f *fakeAPI) setRefuseLogin(v bool) { f.mu.Lock(); f.refuseLogin = v; f.mu.Unlock() }

func (f *fakeAPI) sessions(agentID, via string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.announced[via+" "+agentID])
}
func (f *fakeAPI) frameCount(typ string) int { f.mu.Lock(); defer f.mu.Unlock(); return f.frames[typ] }
func (f *fakeAPI) lastHello(agentID string) *agentws.ReconcileHello {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hellos[agentID]
}
func (f *fakeAPI) resultStatusOf(id string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.resultStatus[id]
}
func (f *fakeAPI) lastDispatchAt() time.Time      { f.mu.Lock(); defer f.mu.Unlock(); return f.lastDispatch }
func (f *fakeAPI) setCapabilities(caps ...string) { f.mu.Lock(); f.capabilities = caps; f.mu.Unlock() }
func (f *fakeAPI) setRefuseREST(status int)       { f.mu.Lock(); f.refuseREST = status; f.mu.Unlock() }
func (f *fakeAPI) setSwallowResults(n int)        { f.mu.Lock(); f.swallow = n; f.mu.Unlock() }
func (f *fakeAPI) setAckOnly(v bool)              { f.mu.Lock(); f.ackOnly = v; f.mu.Unlock() }
func (f *fakeAPI) setRefusal(text string)         { f.mu.Lock(); f.refusal = text; f.mu.Unlock() }
func (f *fakeAPI) setHoldUpgrade(c chan struct{}) { f.mu.Lock(); f.holdUpgrade = c; f.mu.Unlock() }
