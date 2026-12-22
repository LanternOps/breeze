package heartbeat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	gwebsocket "github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// Command reconcile end to end (#14621): this package's intake, store and
// answerer and the real websocket client against a real API that has
// COMMAND_RECONCILE=on. Only the executors are stubs. Skipped unless the
// environment names a local stack:
//
//	COMMAND_RECONCILE=on pnpm wt-stack up
//	BREEZE_RECONCILE_E2E=http://localhost:<port>  the stack's baseUrl
//	BREEZE_RECONCILE_E2E_PG=<container>           its Postgres
//	BREEZE_RECONCILE_E2E_KEY, _SECRET             an enrollment key and the enrollment secret
//	go test -run TestReconcileEndToEnd -v ./internal/heartbeat
//
// It takes about a minute: the server asks 45 seconds after a delivery.
const reconcileE2EEnv = "BREEZE_RECONCILE_E2E"

// lossyLink stands between the agent and the API and loses what it is told to.
type lossyLink struct {
	*httptest.Server
	mu    sync.Mutex
	conns []*gwebsocket.Conn
	// lose is asked for every websocket frame, fromServer or not. loseBeats:
	// heartbeats reach the server, and their answers get lost.
	lose      func(fromServer bool, frame map[string]any) bool
	loseBeats bool
	seen      []map[string]any // frames that got through or not, both ways
}

func newLossyLink(t *testing.T, upstream string) *lossyLink {
	t.Helper()
	l := &lossyLink{}
	up := gwebsocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	l.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		headers := http.Header{}
		for _, name := range []string{"Authorization", "Content-Type", websocket.AgentSessionHeader, "User-Agent"} {
			if v := r.Header.Get(name); v != "" {
				headers.Set(name, v)
			}
		}
		if !gwebsocket.IsWebSocketUpgrade(r) {
			l.forward(w, r, upstream, headers)
			return
		}
		server, resp, err := gwebsocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(upstream, "http")+r.URL.Path, headers)
		if err != nil {
			t.Logf("the API refused the websocket: %v (%v)", err, resp)
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		agent, err := up.Upgrade(w, r, nil)
		if err != nil {
			_ = server.Close()
			return
		}
		l.mu.Lock()
		l.conns = append(l.conns, agent, server)
		l.mu.Unlock()
		pump := func(from, to *gwebsocket.Conn, fromServer bool) {
			defer func() { _, _ = from.Close(), to.Close() }()
			for {
				kind, raw, err := from.ReadMessage()
				if err != nil {
					return
				}
				var frame map[string]any
				_ = json.Unmarshal(raw, &frame)
				l.mu.Lock()
				l.seen = append(l.seen, frame)
				lost := l.lose != nil && l.lose(fromServer, frame)
				l.mu.Unlock()
				if !lost && to.WriteMessage(kind, raw) != nil {
					return
				}
			}
		}
		go pump(server, agent, true)
		pump(agent, server, false)
	}))
	t.Cleanup(func() { l.cut(); l.Close() })
	return l
}

func (l *lossyLink) forward(w http.ResponseWriter, r *http.Request, upstream string, headers http.Header) {
	body, _ := io.ReadAll(r.Body)
	req, err := http.NewRequest(r.Method, upstream+r.URL.Path, bytes.NewReader(body))
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	req.Header = headers
	l.mu.Lock()
	lost := l.loseBeats && strings.HasSuffix(r.URL.Path, "/heartbeat")
	if strings.HasSuffix(r.URL.Path, "/result") && l.lose != nil && l.lose(false, map[string]any{"type": "command_result"}) {
		l.mu.Unlock()
		w.WriteHeader(http.StatusBadRequest) // not retried
		return
	}
	l.mu.Unlock()
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer func() { _ = resp.Body.Close() }()
	answer, _ := io.ReadAll(resp.Body)
	if lost {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(answer)
}

func (l *lossyLink) losing(lose func(fromServer bool, frame map[string]any) bool, beats bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lose, l.loseBeats = lose, beats
}

func (l *lossyLink) cut() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, conn := range l.conns {
		_ = conn.Close()
	}
	l.conns = nil
}

func (l *lossyLink) frames(match func(map[string]any) bool) (n int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, frame := range l.seen {
		if match(frame) {
			n++
		}
	}
	return n
}

func e2eSQL(t *testing.T, sql string) string {
	t.Helper()
	out, err := exec.Command("docker", "exec", os.Getenv(reconcileE2EEnv+"_PG"), "psql", "-U", "breeze", "-d", "breeze", "-v", "ON_ERROR_STOP=1", "-qAtc", sql).CombinedOutput()
	if err != nil {
		t.Fatalf("%s: %v\n%s", sql, err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestReconcileEndToEnd(t *testing.T) {
	upstream := os.Getenv(reconcileE2EEnv)
	if upstream == "" {
		t.Skip("needs a local API stack, see above")
	}
	body, err := json.Marshal(map[string]any{
		"enrollmentKey": os.Getenv(reconcileE2EEnv + "_KEY"), "enrollmentSecret": os.Getenv(reconcileE2EEnv + "_SECRET"),
		"hostname": "reconcile-e2e-" + uuid.NewString()[:8], "osType": "linux", "osVersion": "test", "architecture": "amd64", "agentVersion": "99.0.0",
	})
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(upstream+"/api/v1/agents/enroll", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var enrolled struct{ AgentID, DeviceID, AuthToken string }
	if err := json.Unmarshal(raw, &enrolled); err != nil || enrolled.AuthToken == "" {
		t.Fatalf("enroll: %d %s", resp.StatusCode, raw)
	}

	link := newLossyLink(t, upstream)
	p := startIntakeProcess(t, link.URL, t.TempDir(), nil)
	cfg := &config.Config{AgentID: enrolled.AgentID, ServerURL: link.URL, AuthToken: enrolled.AuthToken}
	p.config, p.secureToken = cfg, secmem.NewSecureString(enrolled.AuthToken)
	p.principalTokens = p.newHeartbeatPrincipalTokens()

	const resent, resentToo, restart, unsent = "list_processes", "list_services", "schedule_reboot", "hardware_profile"
	for _, typ := range []string{resent, resentToo, restart, unsent} {
		withRunCounter(t, p, typ) // never the real one
	}
	queue := func(typ string) string {
		return e2eSQL(t, fmt.Sprintf(`INSERT INTO device_commands (device_id, type, payload, status) VALUES ('%s', '%s', '{}', 'pending') RETURNING id`, enrolled.DeviceID, typ))
	}
	row := func(id string) string {
		return e2eSQL(t, fmt.Sprintf(`SELECT status || '|' || coalesce(result->>'status', '') || '|' || (redelivered_at IS NOT NULL) FROM device_commands WHERE id = '%s'`, id))
	}
	isFrame := func(typ, id string) func(map[string]any) bool {
		return func(f map[string]any) bool {
			return f["type"] == typ && (id == "" || f["id"] == id || f["commandId"] == id)
		}
	}

	// The server hands over what is pending as soon as the agent connects. The two
	// commands are lost on the way, the result of a third on the way back.
	lostOnTheWay := []string{queue(resent), queue(restart)}
	resultLost := queue(unsent)
	link.losing(func(fromServer bool, f map[string]any) bool {
		return fromServer && (f["id"] == lostOnTheWay[0] || f["id"] == lostOnTheWay[1]) || !fromServer && f["type"] == "command_result"
	}, false)
	ws := websocket.New(&websocket.Config{ServerURL: link.URL, AgentID: enrolled.AgentID, AuthToken: secmem.NewSecureString(enrolled.AuthToken),
		StartDialWindow: noStartDialJitter(), FirstReconnectWindow: new(time.Duration)}, p.HandleCommand)
	p.SetWebSocketClient(ws)
	go ws.Start()
	t.Cleanup(ws.Stop)
	awaitCond(t, "the server to offer reconcile", func() bool { return ws.HasServerCapability(websocket.CommandReconcileCapability) })
	awaitCond(t, "the hello", func() bool { return link.frames(isFrame(websocket.ReconcileHelloType, "")) == 1 })
	awaitCond(t, "the deliveries", func() bool {
		return link.frames(isFrame(resent, "")) == 1 && link.frames(isFrame(restart, "")) == 1 && p.runs.of(resultLost) == 1
	})

	// Another is lost with the answer to a heartbeat, which does name the session.
	lostWithABeat := queue(resentToo)
	link.losing(link.lose, true)
	if _, ok := p.doHeartbeatPost(link.URL, &HeartbeatPayload{Status: "ok", AgentVersion: "99.0.0"}); ok {
		t.Fatal("setup: the answer to the beat was not lost")
	}
	all := append(lostOnTheWay, resultLost, lostWithABeat)
	for _, id := range all {
		if got := row(id); got != "sent||false" {
			t.Fatalf("%s is %q after the losses", id, got)
		}
	}

	// The connection is cut and comes back. Nothing is lost from now on.
	link.losing(nil, false)
	link.cut()
	awaitCond(t, "the next hello", func() bool { return link.frames(isFrame(websocket.ReconcileHelloType, "")) == 2 })
	want := map[string]string{lostOnTheWay[0]: "completed||true", lostWithABeat: "completed||true", resultLost: "completed||false", lostOnTheWay[1]: "failed|not_received|false"}
	deadline := time.Now().Add(2 * time.Minute)
	for id, end := range want {
		for got := ""; ; time.Sleep(time.Second) {
			got = row(id)
			if parts := strings.Split(got, "|"); parts[0] == "completed" {
				got = parts[0] + "||" + parts[2]
			}
			if got == end {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s is %q, want %q", id, row(id), end)
			}
		}
	}
	time.Sleep(5 * time.Second) // for anything that should not follow

	for id, runs := range map[string]int{lostOnTheWay[0]: 1, lostWithABeat: 1, resultLost: 1, lostOnTheWay[1]: 0} {
		p.wantRuns(t, id, runs)
	}
	for id, end := range want {
		if got := row(id); !strings.HasPrefix(end, strings.Split(got, "|")[0]) {
			t.Fatalf("%s changed to %q", id, got)
		}
	}
	redelivered := link.frames(func(f map[string]any) bool { return f["redeliveryOf"] != nil })
	answers := link.frames(isFrame(websocket.ReconcileAnswerType, ""))
	if redelivered != 2 || answers == 0 {
		t.Fatalf("%d re-sends and %d answers", redelivered, answers)
	}
	t.Logf("rows: %v; re-sends: %d; answers: %d", want, redelivered, answers)
}
