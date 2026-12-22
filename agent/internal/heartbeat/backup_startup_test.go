package heartbeat

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/ech"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
	gws "github.com/gorilla/websocket"
)

func TestBackupStartupReport(t *testing.T) {
	for _, socketFirst := range []bool{true, false} {
		h := &Heartbeat{}
		ws := &websocket.Client{}
		h.SetWebSocketClient(ws)
		first, second := h.beginBackupStartup, ws.BeginBackupStartup
		if socketFirst {
			first, second = second, first
		}
		for _, attempt := range []struct {
			start   func(context.Context, http.Header) func(bool)
			success bool
			want    string
		}{
			{first, false, "[]"}, {second, true, "[]"}, {first, true, ""}, {second, true, ""},
		} {
			headers := http.Header{}
			end := attempt.start(context.Background(), headers)
			end(attempt.success)
			if got := headers.Get("X-Breeze-Backup-In-Flight"); got != attempt.want {
				t.Fatalf("socket first %t: got %q want %q", socketFirst, got, attempt.want)
			}
		}
	}
}

func TestBackupStartupConcurrent(t *testing.T) {
	h := &Heartbeat{}
	results := make(chan string, 2)
	for range 2 {
		go func() {
			headers := http.Header{}
			finish := h.beginBackupStartup(context.Background(), headers)
			results <- headers.Get("X-Breeze-Backup-In-Flight")
			finish(true)
		}()
	}
	if first, next := <-results, <-results; first != "[]" || next != "" {
		t.Fatalf("startup headers: %q then %q", first, next)
	}
}

func TestBackupStartupJournal(t *testing.T) {
	for typ, guidance := range map[string]string{
		"backup_restore":      "Check the restored files",
		"backup_verify":       "Run verification again",
		"backup_test_restore": "Run verification again",
		"backup_run":          "next run",
	} {
		t.Run(typ, func(t *testing.T) {
			root := t.TempDir()
			outbox := newBackupResultOutbox(root)
			newCommandJournal(commandJournalDir(root)).Begin(Command{ID: journalTestCmdID, Type: typ})
			newCommandJournal(commandJournalDir(root)).Recover(outbox)
			got := flushAll(t, outbox)
			if len(got) != 1 || !strings.Contains(got[0].Error, guidance) {
				t.Fatalf("interrupted %s: %+v", typ, got)
			}
		})
	}
}

// Exercise the real TLS and upgrade handshake entirely in memory.
type startupListener struct {
	pending chan net.Conn
	done    chan struct{}
	once    sync.Once
}

func (l *startupListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.pending:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *startupListener) Close() error { l.once.Do(func() { close(l.done) }); return nil }

func (l *startupListener) Addr() net.Addr { return &net.TCPAddr{} }

func (l *startupListener) dial(ctx context.Context, _, _ string) (net.Conn, error) {
	c, s := net.Pipe()
	select {
	case l.pending <- s:
		return c, nil
	case <-ctx.Done():
		_ = c.Close()
		_ = s.Close()
		return nil, ctx.Err()
	}
}

func startupServer(t *testing.T, handler http.Handler) (*Heartbeat, *websocket.Client) {
	l := &startupListener{pending: make(chan net.Conn), done: make(chan struct{})}
	srv := &httptest.Server{Listener: l, Config: &http.Server{Handler: handler}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	url := "https://" + srv.Certificate().DNSNames[0]
	t.Cleanup(ech.SetSharedForTest(ech.New(ech.Options{TCPDial: l.dial})))
	tr := srv.Client().Transport.(*http.Transport)
	tr.DialContext = l.dial
	h := newRecoveryMarkerTestHeartbeat(&config.Config{AgentID: "a", ServerURL: url, AuthToken: "t"})
	h.client = srv.Client()
	ws := websocket.New(&websocket.Config{
		ServerURL: url, AgentID: "a", AuthToken: secmem.NewSecureString("t"),
		StartDialWindow: noStartDialJitter(), TLSConfig: tr.TLSClientConfig,
	}, nil)
	h.SetWebSocketClient(ws)
	return h, ws
}

func TestBackupStartupStopDuringHTTP(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{})
	h, ws := startupServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_, _ = w.Write([]byte("{}"))
	}))
	entering := make(chan struct{})
	begin := ws.BeginBackupStartup
	ws.BeginBackupStartup = func(ctx context.Context, headers http.Header) func(bool) {
		close(entering)
		return begin(ctx, headers)
	}
	posted := make(chan struct{})
	go func() { defer close(posted); h.doHeartbeatPost(h.config.ServerURL, &HeartbeatPayload{}) }()
	defer func() { close(release); <-posted }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("heartbeat did not start")
	}
	stopped := make(chan struct{})
	go func() { defer close(stopped); ws.Start() }()
	defer ws.Stop()
	select {
	case <-entering:
	case <-time.After(5 * time.Second):
		t.Fatal("socket did not start")
	}
	ws.Stop()
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("dial still waiting for HTTP after Stop")
	}
}

func TestBackupStartupTransports(t *testing.T) {
	for _, first := range []string{"HTTP", "WebSocket"} {
		t.Run(first, func(t *testing.T) {
			reports := make(chan string, 4)
			upgrader := gws.Upgrader{}
			h, ws := startupServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				reports <- r.Header.Get("X-Breeze-Backup-In-Flight")
				if r.Method == http.MethodPost {
					_, _ = w.Write([]byte("{}"))
					return
				}
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer func() { _ = conn.Close() }()
				conn.SetCloseHandler(func(int, string) error { return nil })
				_ = conn.WriteJSON(map[string]string{"type": "connected"})
				for {
					if _, _, err := conn.ReadMessage(); err != nil {
						return
					}
				}
			}))
			connected := make(chan struct{}, 2)
			ws.OnConnected = func() { connected <- struct{}{} }
			post := func() {
				if _, ok := h.doHeartbeatPost(h.config.ServerURL, &HeartbeatPayload{}); !ok {
					t.Fatal("heartbeat failed")
				}
			}
			wait := func() {
				select {
				case <-connected:
				case <-time.After(15 * time.Second):
					t.Fatal("socket did not connect")
				}
			}
			if first == "HTTP" {
				post()
			}
			stopped := make(chan struct{})
			go func() { defer close(stopped); ws.Start() }()
			defer func() { ws.Stop(); <-stopped }()
			wait()
			post()
			ws.ForceReconnect()
			wait()
			count := 3
			if first == "HTTP" {
				count++
			}
			if len(reports) != count {
				t.Fatalf("got %d requests, want %d", len(reports), count)
			}
			for i := range count {
				got := <-reports
				want := ""
				if i == 0 {
					want = "[]"
				}
				if got != want {
					t.Fatalf("request %d report %q want %q", i, got, want)
				}
			}
		})
	}
}
