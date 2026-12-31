package tunnel

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// rawServer runs serve for each connection to a local port, and closes it after.
func rawServer(t *testing.T, serve func(net.Conn)) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				serve(conn)
			}()
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port
}

// readRequest reads the request, so that the close that follows is no reset.
func readRequest(conn net.Conn) { _, _ = http.ReadRequest(bufio.NewReader(conn)) }

// answer sends text after the request, and hold keeps the connection open then.
func answer(text string, hold bool) func(net.Conn) {
	return func(conn net.Conn) {
		readRequest(conn)
		_, _ = io.WriteString(conn, text)
		if hold {
			_, _ = io.Copy(io.Discard, conn) // until the agent hangs up
		}
	}
}

func overTLS(t *testing.T, change func(*tls.Config), serve func(net.Conn)) func(net.Conn) {
	t.Helper()
	srv := httptest.NewUnstartedServer(nil)
	srv.StartTLS()
	t.Cleanup(srv.Close)
	config := &tls.Config{Certificates: srv.TLS.Certificates}
	if change != nil {
		change(config)
	}
	return func(conn net.Conn) {
		secure := tls.Server(conn, config)
		if secure.Handshake() == nil {
			serve(secure)
		}
		_ = secure.Close()
	}
}

func closedPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	return ln.Addr().(*net.TCPAddr).Port
}

func localRequest(scheme string, port int) FetchRequest {
	return FetchRequest{Scheme: scheme, Host: "127.0.0.1", Port: port, Method: "GET", Path: "/page?token=hidden", SkipTLSVerify: scheme == "https"}
}

func wantCode(t *testing.T, err error, code string) {
	t.Helper()
	var target *TargetError
	if !errors.As(err, &target) || target.Code != code || target.Err == nil {
		t.Fatalf("error %T %v, want %s", err, err, code)
	}
	if strings.Contains(err.Error(), "hidden") {
		t.Fatalf("the error holds the requested URL: %v", err)
	}
}

func TestFetchNamesWhatTheTargetDid(t *testing.T) {
	hold := func(conn net.Conn) { _, _ = io.Copy(io.Discard, conn) }
	reset := func(conn net.Conn) {
		readRequest(conn)
		_ = conn.(*net.TCPConn).SetLinger(0)
	}
	const slow = 400 * time.Millisecond // for a target that never answers
	const ample = 20 * time.Second
	for name, c := range map[string]struct {
		scheme  string
		serve   func(net.Conn)
		timeout time.Duration
		want    string
	}{
		"headers never sent":            {"http", hold, slow, CodeTargetResponseTimeout},
		"headers never finished":        {"http", answer("HTTP/1.1 200 OK\r\nServer: x", true), slow, CodeTargetResponseTimeout},
		"body never finished":           {"http", answer("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf", true), slow, CodeTargetResponseTimeout},
		"TLS never answered":            {"https", hold, slow, CodeTargetResponseTimeout},
		"headers never sent over TLS":   {"https", overTLS(t, nil, hold), slow, CodeTargetResponseTimeout},
		"closed at once":                {"http", func(net.Conn) {}, ample, CodeTargetConnectionClosed},
		"closed after the request":      {"http", answer("", false), ample, CodeTargetConnectionClosed},
		"reset after the request":       {"http", reset, ample, CodeTargetConnectionClosed},
		"closed within the headers":     {"http", answer("HTTP/1.1 200 OK\r\nServer: x", false), ample, CodeTargetConnectionClosed},
		"body cut off":                  {"http", answer("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf", false), ample, CodeTargetConnectionClosed},
		"chunked body cut off":          {"http", answer("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nhalf\r\n", false), ample, CodeTargetConnectionClosed},
		"closed at once instead of TLS": {"https", func(net.Conn) {}, ample, CodeTargetConnectionClosed},
		"closed after the handshake":    {"https", overTLS(t, nil, func(net.Conn) {}), ample, CodeTargetConnectionClosed},
		"body cut off over TLS": {"https", overTLS(t, nil, answer("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf", false)), ample,
			CodeTargetConnectionClosed},
		"SSH banner":                 {"http", answer("SSH-2.0-OpenSSH_9.6\r\n", true), ample, CodeTargetNotHTTP},
		"telnet without a line end":  {"http", answer("\xff\xfd\x18\xff\xfd\x20", true), slow, CodeTargetNotHTTP},
		"other bytes, then closed":   {"http", answer("\x15\x03\x01\x00\x02\x02\x0a", false), ample, CodeTargetNotHTTP},
		"fewer bytes than a version": {"http", answer("ok", false), ample, CodeTargetNotHTTP},
		"not a status line":          {"http", answer("HTTP/1.1 okay\r\n\r\n", true), ample, CodeTargetNotHTTP},
		"malformed body":             {"http", answer("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n", true), ample, CodeTargetNotHTTP},
		"not HTTP over TLS":          {"https", overTLS(t, nil, answer("SSH-2.0-OpenSSH_9.6\r\n", true)), ample, CodeTargetNotHTTP},
		"TLS to a plain HTTP port":   {"https", answer("HTTP/1.0 400 Bad Request\r\n\r\n", false), ample, CodeTargetTLSFailed},
		"TLS to an SSH port":         {"https", func(conn net.Conn) { _, _ = io.WriteString(conn, "SSH-2.0-OpenSSH_9.6\r\n"); hold(conn) }, ample, CodeTargetTLSFailed},
		"no common TLS version":      {"https", overTLS(t, func(c *tls.Config) { c.MinVersion, c.MaxVersion = tls.VersionTLS10, tls.VersionTLS11 }, hold), ample, CodeTargetTLSFailed},
		"client certificate demanded": {"https", overTLS(t, func(c *tls.Config) { c.ClientAuth = tls.RequireAnyClientCert }, hold), ample,
			CodeTargetTLSFailed},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			_, err := Fetch(context.Background(), localRequest(c.scheme, rawServer(t, c.serve)), c.timeout, 1<<20)
			wantCode(t, err, c.want)
		})
	}
}

func TestFetchNamesWhyThereIsNoConnection(t *testing.T) {
	_, err := Fetch(context.Background(), localRequest("http", closedPort(t)), 20*time.Second, 1<<20)
	wantCode(t, err, CodeTargetRefused)

	silent := func(ctx context.Context, _, _ string) (net.Conn, error) { <-ctx.Done(); return nil, ctx.Err() }
	fails := func(err error) dialFunc {
		return func(context.Context, string, string) (net.Conn, error) {
			return nil, &net.OpError{Op: "dial", Net: "tcp", Err: err}
		}
	}
	for _, scheme := range []string{"http", "https"} {
		_, err = fetchVia(context.Background(), localRequest(scheme, 80), 50*time.Millisecond, 1<<20, silent)
		wantCode(t, err, CodeTargetTimeout)
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		_, err = fetchVia(ctx, localRequest(scheme, 80), 20*time.Second, 1<<20, silent)
		cancel()
		wantCode(t, err, CodeTargetTimeout)
		_, err = fetchVia(context.Background(), localRequest(scheme, 80), 20*time.Second, 1<<20, fails(os.ErrDeadlineExceeded))
		wantCode(t, err, CodeTargetTimeout)
	}
}

// What says nothing about the target gets none of its codes.
func TestFetchKeepsOtherErrors(t *testing.T) {
	notOurs := func(what string, err error) {
		t.Helper()
		var target *TargetError
		if err == nil || errors.As(err, &target) || errors.Is(err, ErrTLSCertUntrusted) {
			t.Errorf("%s: %v", what, err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	port := rawServer(t, func(conn net.Conn) { readRequest(conn); cancel(); _, _ = io.Copy(io.Discard, conn) })
	_, err := Fetch(ctx, localRequest("http", port), 20*time.Second, 1<<20)
	notOurs("cancelled by the caller", err)

	_, err = fetchVia(context.Background(), localRequest("http", 80), 20*time.Second, 1<<20,
		func(context.Context, string, string) (net.Conn, error) {
			return nil, &net.OpError{Op: "dial", Err: errors.New("no socket")}
		})
	notOurs("no socket on this computer", err)

	bad := localRequest("http", 80)
	bad.Path = "no-slash"
	_, err = Fetch(context.Background(), bad, time.Second, 1)
	if notOurs("bad path", err); err.Error() != "path must start with /" {
		t.Error(err)
	}
	bad = localRequest("http", 80)
	bad.Headers = map[string][]string{"X-Bad": {"a\nb"}}
	_, err = Fetch(context.Background(), bad, time.Second, 1)
	notOurs("bad header", err)
}

func TestFetchSelfSignedStaysUntrusted(t *testing.T) {
	req := localRequest("https", rawServer(t, overTLS(t, nil, answer("HTTP/1.1 200 OK\r\n\r\n", false))))
	req.SkipTLSVerify = false
	if _, err := Fetch(context.Background(), req, 20*time.Second, 1<<20); err != ErrTLSCertUntrusted {
		t.Fatalf("%T %v", err, err)
	}
}

// Windows reports its own numbers. The mapping is a plain function, so this runs
// on every platform.
func TestWindowsErrnoKind(t *testing.T) {
	for number, want := range map[uintptr]errnoKind{
		10050: errnoUnreachable, 10051: errnoUnreachable, 10064: errnoUnreachable, 10065: errnoUnreachable, 1231: errnoUnreachable, 1232: errnoUnreachable,
		10060: errnoTimeout, 121: errnoTimeout,
		10061: errnoRefused, 1225: errnoRefused,
		10052: errnoClosed, 10053: errnoClosed, 10054: errnoClosed, 10058: errnoClosed, 64: errnoClosed, 1236: errnoClosed,
		0: errnoOther, 5: errnoOther, 10013: errnoOther, 10024: errnoOther, 10048: errnoOther, 10049: errnoOther, 10055: errnoOther,
	} {
		if got := windowsErrnoKind(number); got != want {
			t.Errorf("%d: %d, want %d", number, got, want)
		}
	}
}

// platformErrnos are the numbers that this system really returns.
func TestFetchReadsTheSystemsNumbers(t *testing.T) {
	for number, want := range platformErrnos {
		t.Run(fmt.Sprint(uintptr(number)), func(t *testing.T) {
			dial := func(context.Context, string, string) (net.Conn, error) {
				return nil, &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", number)}
			}
			_, err := fetchVia(context.Background(), localRequest("http", 80), 20*time.Second, 1, dial)
			wantCode(t, err, want)
		})
	}
	_, err := fetchVia(context.Background(), localRequest("http", 80), 20*time.Second, 1, func(context.Context, string, string) (net.Conn, error) {
		return nil, os.NewSyscallError("connect", syscall.EACCES) // a rule on this computer
	})
	var target *TargetError
	if err == nil || errors.As(err, &target) {
		t.Fatal(err)
	}
}
