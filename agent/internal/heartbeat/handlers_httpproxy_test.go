package heartbeat

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/tunnel"
)

// TestFetchAndEncodeHttp exercises the post-guard fetch→encode path against a
// loopback httptest server. This helper does NOT run the deny list, so binding to
// 127.0.0.1 is fine here — the guards are tested separately in
// TestHandleHttpRequest. This runs deterministically in ANY environment,
// including CI containers that only have a loopback interface.
func TestFetchAndEncodeHttp(t *testing.T) {
	const responseBody = "hello from loopback proxy"

	var gotHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHeader = r.Header.Get("X-Forwarded-Probe")
		w.Header().Set("X-Test", "yes")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(responseBody))
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse server URL: %v", err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatalf("parse server port: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	result := fetchAndEncodeHttp(ctx, tunnel.FetchRequest{
		Scheme:  "http",
		Host:    u.Hostname(),
		Port:    port,
		Method:  "GET",
		Path:    "/",
		Headers: map[string][]string{"X-Forwarded-Probe": {"probe-value"}},
	}, time.Now())

	if result.Status != "completed" {
		t.Fatalf("status = %q, error = %q, want completed", result.Status, result.Error)
	}

	var payload struct {
		Status    int                 `json:"status"`
		Headers   map[string][]string `json:"headers"`
		BodyB64   string              `json:"bodyB64"`
		Truncated bool                `json:"truncated"`
	}
	if err := json.Unmarshal([]byte(result.Stdout), &payload); err != nil {
		t.Fatalf("unmarshal stdout: %v\nstdout=%s", err, result.Stdout)
	}

	if payload.Status != http.StatusOK {
		t.Errorf("payload.status = %d, want 200", payload.Status)
	}
	if payload.Truncated {
		t.Errorf("payload.truncated = true, want false")
	}

	body, err := base64.StdEncoding.DecodeString(payload.BodyB64)
	if err != nil {
		t.Fatalf("decode bodyB64: %v", err)
	}
	if string(body) != responseBody {
		t.Errorf("body = %q, want %q", string(body), responseBody)
	}

	if vals := payload.Headers["X-Test"]; len(vals) == 0 || vals[0] != "yes" {
		t.Errorf("X-Test response header = %v, want [yes]", vals)
	}

	if gotHeader != "probe-value" {
		t.Errorf("forwarded request header X-Forwarded-Probe = %q, want %q", gotHeader, "probe-value")
	}
}

// TestHandleHttpRequest covers the full-handler guard paths and an end-to-end
// happy path. The blocked/empty-allowlist subtests run everywhere; the
// end-to-end subtest needs a non-loopback interface (127/8 is block-listed) and
// skips gracefully where none exists — the fetch→encode path is covered
// deterministically by TestFetchAndEncodeHttp regardless.
func TestHandleHttpRequest(t *testing.T) {
	t.Run("blocked target is rejected", func(t *testing.T) {
		// 127.0.0.1 is on the hardcoded block list for non-VNC connections.
		result := handleHttpRequest(&Heartbeat{}, Command{
			Payload: map[string]any{
				"targetHost":     "127.0.0.1",
				"targetPort":     float64(8080),
				"scheme":         "http",
				"method":         "GET",
				"path":           "/",
				"allowlistRules": []any{"127.0.0.1/32:8080"},
			},
		})

		if result.Status != "failed" {
			t.Fatalf("status = %q, want failed", result.Status)
		}
		if !strings.Contains(result.Error, "blocked") {
			t.Fatalf("error = %q, want 'blocked' mention", result.Error)
		}
	})

	t.Run("empty allowlist is rejected", func(t *testing.T) {
		// A public-routable IP that is not on the block list but has no allowlist rules.
		result := handleHttpRequest(&Heartbeat{}, Command{
			Payload: map[string]any{
				"targetHost": "203.0.113.1", // TEST-NET-3, not in blockedNetworks
				"targetPort": float64(80),
				"scheme":     "http",
				"method":     "GET",
				"path":       "/",
				// allowlistRules absent → empty slice → deny
			},
		})

		if result.Status != "failed" {
			t.Fatalf("status = %q, want failed", result.Status)
		}
		if !strings.Contains(result.Error, "not permitted") {
			t.Fatalf("error = %q, want 'not permitted' mention", result.Error)
		}
	})

	t.Run("unsupported scheme is rejected", func(t *testing.T) {
		result := handleHttpRequest(&Heartbeat{}, Command{
			Payload: map[string]any{
				"targetHost":     "203.0.113.5",
				"targetPort":     float64(80),
				"scheme":         "file",
				"method":         "GET",
				"path":           "/etc/passwd",
				"allowlistRules": []any{"203.0.113.5/32:80"},
			},
		})

		if result.Status != "failed" {
			t.Fatalf("status = %q, want failed", result.Status)
		}
		if !strings.Contains(result.Error, "unsupported scheme") {
			t.Fatalf("error = %q, want 'unsupported scheme' mention", result.Error)
		}
	})

	t.Run("host-injection path is rejected", func(t *testing.T) {
		// A path of "@evil.example/x" would, under naive string concat, re-parse
		// so the host becomes evil.example — bypassing the allowlist. The handler
		// must reject it before any fetch.
		result := handleHttpRequest(&Heartbeat{}, Command{
			Payload: map[string]any{
				"targetHost":     "203.0.113.5",
				"targetPort":     float64(80),
				"scheme":         "http",
				"method":         "GET",
				"path":           "@evil.example/x",
				"allowlistRules": []any{"203.0.113.5/32:80"},
			},
		})

		if result.Status != "failed" {
			t.Fatalf("status = %q, want failed", result.Status)
		}
		if !strings.Contains(result.Error, "path must start with /") {
			t.Fatalf("error = %q, want 'path must start with /' mention", result.Error)
		}
	})

	t.Run("skipTlsVerify=true threads through handler and accepts self-signed HTTPS cert (Leg A)", func(t *testing.T) {
		// Leg A: proves skipTlsVerify flows from cmd.Payload through handleHttpRequest
		// into tunnel.FetchRequest.SkipTLSVerify. The self-signed cert used by
		// httptest.StartTLS() would be rejected by default TLS verification; if the
		// flag did NOT thread through, this subtest would get "failed"/"tls_cert_untrusted"
		// instead of "completed". Non-vacuity: flip skipTlsVerify to false (or remove
		// it) and the test fails — the completed result is only achievable because the
		// flag disabled cert verification all the way down.
		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		srv.StartTLS()
		defer srv.Close()

		port := srv.Listener.Addr().(*net.TCPAddr).Port
		host := routeProxyTargetToLoopback(t, port)
		allowlistRule := host + "/32:" + strconv.Itoa(port)

		result := handleHttpRequest(&Heartbeat{}, Command{
			Payload: map[string]any{
				"targetHost":     host,
				"targetPort":     float64(port),
				"scheme":         "https",
				"skipTlsVerify":  true,
				"method":         "GET",
				"path":           "/",
				"allowlistRules": []any{allowlistRule},
			},
		})

		if result.Status != "completed" {
			t.Fatalf("Leg A: status = %q, error = %q; want completed (skipTlsVerify must reach Fetch to accept the self-signed cert)", result.Status, result.Error)
		}
	})

	t.Run("skipTlsVerify=false (default) rejects self-signed HTTPS cert with stable token (Leg B)", func(t *testing.T) {
		// Leg B: proves the verify-on path through handleHttpRequest yields the stable
		// "tls_cert_untrusted" error token. Mirrors Leg A's setup but omits
		// skipTlsVerify so it defaults to false, which should trigger cert rejection.
		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		srv.StartTLS()
		defer srv.Close()

		port := srv.Listener.Addr().(*net.TCPAddr).Port
		host := routeProxyTargetToLoopback(t, port)
		allowlistRule := host + "/32:" + strconv.Itoa(port)

		result := handleHttpRequest(&Heartbeat{}, Command{
			Payload: map[string]any{
				"targetHost": host,
				"targetPort": float64(port),
				"scheme":     "https",
				// skipTlsVerify omitted → defaults to false → cert verification ON
				"method":         "GET",
				"path":           "/",
				"allowlistRules": []any{allowlistRule},
			},
		})

		if result.Status != "failed" {
			t.Fatalf("Leg B: status = %q, want failed (self-signed cert must be rejected when skipTlsVerify=false)", result.Status)
		}
		if result.Error != "tls_cert_untrusted" {
			t.Fatalf("Leg B: error = %q, want tls_cert_untrusted (stable API token must be returned)", result.Error)
		}
	})

	t.Run("allowed target returns completed result with decoded body", func(t *testing.T) {
		const responseBody = "hello from proxy"

		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("X-Test", "yes")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(responseBody))
		}))

		srv.Start()
		defer srv.Close()

		port := srv.Listener.Addr().(*net.TCPAddr).Port
		host := routeProxyTargetToLoopback(t, port)

		allowlistRule := host + "/32:" + strconv.Itoa(port)

		result := handleHttpRequest(&Heartbeat{}, Command{
			Payload: map[string]any{
				"targetHost":     host,
				"targetPort":     float64(port),
				"scheme":         "http",
				"method":         "GET",
				"path":           "/",
				"allowlistRules": []any{allowlistRule},
			},
		})

		if result.Status != "completed" {
			t.Fatalf("status = %q, error = %q, want completed", result.Status, result.Error)
		}

		var payload struct {
			Status    int                 `json:"status"`
			Headers   map[string][]string `json:"headers"`
			BodyB64   string              `json:"bodyB64"`
			Truncated bool                `json:"truncated"`
		}
		if err := json.Unmarshal([]byte(result.Stdout), &payload); err != nil {
			t.Fatalf("unmarshal stdout: %v\nstdout=%s", err, result.Stdout)
		}

		if payload.Status != http.StatusOK {
			t.Errorf("payload.status = %d, want 200", payload.Status)
		}
		if payload.Truncated {
			t.Errorf("payload.truncated = true, want false")
		}

		body, err := base64.StdEncoding.DecodeString(payload.BodyB64)
		if err != nil {
			t.Fatalf("decode bodyB64: %v", err)
		}
		if string(body) != responseBody {
			t.Errorf("body = %q, want %q", string(body), responseBody)
		}

		if vals := payload.Headers["X-Test"]; len(vals) == 0 || vals[0] != "yes" {
			t.Errorf("X-Test header = %v, want [yes]", vals)
		}
	})
}

func TestFetchAndEncodeHttp_TLSCertUntrusted(t *testing.T) {
	// Self-signed TLS server; SkipTLSVerify=false must yield the typed token.
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
	}))
	defer srv.Close()

	host, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "https://"))
	port, _ := strconv.Atoi(portStr)

	res := fetchAndEncodeHttp(context.Background(), tunnel.FetchRequest{
		Scheme: "https", Host: host, Port: port, Method: "GET", Path: "/",
		SkipTLSVerify: false,
	}, time.Now())

	if res.Status != "failed" {
		t.Fatalf("want failed, got %q", res.Status)
	}
	if res.Error != "tls_cert_untrusted" {
		t.Fatalf("want error token tls_cert_untrusted, got %q", res.Error)
	}
}

// routeProxyTargetToLoopback makes the destination check send
// handleHttpRequest to a loopback test server. The server stays on 127.0.0.1:
// listening on a non-loopback address makes the macOS firewall ask about
// heartbeat.test on every run. The deny list and allowlist are covered by
// tunnel.ResolveDestination's own tests. It returns the target host to put in
// the payload, and checks that the handler passed that host, the port and the
// payload's allowlist rule to the destination check.
func routeProxyTargetToLoopback(t *testing.T, port int) string {
	t.Helper()
	const host = "192.0.2.10"
	previous := resolveTunnelDestination
	resolveTunnelDestination = func(gotHost string, gotPort int, isVNC bool, rules []tunnel.AllowlistRule) (string, error) {
		if gotHost != host || gotPort != port || isVNC {
			t.Fatalf("destination check got %s:%d vnc=%v, want %s:%d vnc=false", gotHost, gotPort, isVNC, host, port)
		}
		if len(rules) != 1 || rules[0].Network.String() != host+"/32" {
			t.Fatalf("destination check got rules %v, want the payload's %s/32 rule", rules, host)
		}
		return "127.0.0.1", nil
	}
	t.Cleanup(func() { resolveTunnelDestination = previous })
	return host
}

// The code is the whole error text: the API matches it so.
func TestFetchAndEncodeHttp_TargetCodeIsTheWholeError(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	req := tunnel.FetchRequest{Scheme: "http", Host: "127.0.0.1", Port: port, Method: "GET", Path: "/"}
	if res := fetchAndEncodeHttp(context.Background(), req, time.Now()); res.Status != "failed" || res.Error != "target_refused" {
		t.Fatalf("%+v", res)
	}

	previous := fetchTunnelHTTP
	t.Cleanup(func() { fetchTunnelHTTP = previous })
	for _, code := range []string{"target_timeout", "target_refused", "target_unreachable", "target_tls_failed", "target_not_http",
		"target_response_timeout", "target_connection_closed"} {
		fetchTunnelHTTP = func(context.Context, tunnel.FetchRequest, time.Duration, int64) (*tunnel.FetchResponse, error) {
			return nil, fmt.Errorf("wrapped: %w", &tunnel.TargetError{Code: code, Err: errors.New("detail")})
		}
		if res := fetchAndEncodeHttp(context.Background(), req, time.Now()); res.Status != "failed" || res.Error != code {
			t.Errorf("%+v, want %s", res, code)
		}
	}
	fetchTunnelHTTP = func(context.Context, tunnel.FetchRequest, time.Duration, int64) (*tunnel.FetchResponse, error) {
		return nil, errors.New("path must start with /")
	}
	if res := fetchAndEncodeHttp(context.Background(), req, time.Now()); res.Error != "path must start with /" {
		t.Errorf("a refusal of the agent changed: %+v", res)
	}
}
