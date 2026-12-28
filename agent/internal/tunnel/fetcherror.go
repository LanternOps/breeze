package tunnel

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http/httptrace"
	"net/url"
	"sync"
	"syscall"
)

// The codes of a TargetError. The API matches them as the whole error text of a
// failed http_request.
const (
	CodeTargetTimeout          = "target_timeout"           // no answer to the connection
	CodeTargetRefused          = "target_refused"           // the device is there, nothing listens on the port
	CodeTargetUnreachable      = "target_unreachable"       // no route from this computer
	CodeTargetTLSFailed        = "target_tls_failed"        // no secure connection, for another reason than the certificate
	CodeTargetNotHTTP          = "target_not_http"          // the answer is not HTTP
	CodeTargetResponseTimeout  = "target_response_timeout"  // connected, but no complete answer in time
	CodeTargetConnectionClosed = "target_connection_closed" // the device closed the connection
)

// TargetError is a failed Fetch for which the target, or the way to it, is the
// reason.
type TargetError struct {
	Code string // one of the Code constants
	Err  error  // what the network or the library reported
}

func (e *TargetError) Error() string { return e.Code + ": " + e.Err.Error() }
func (e *TargetError) Unwrap() error { return e.Err }

// fetchProgress is how far one request came. net/http reports many failures
// without a type, so what they mean is read from what the connection did. Its
// goroutines may still run when the request has ended.
type fetchProgress struct {
	secure bool // https

	mu         sync.Mutex
	connected  bool
	handshaken bool
	answered   bool   // at least one byte of a response, after TLS
	first      []byte // the first bytes from the network, for http the start of the response
	closed     bool   // the other side closed the connection, or it was reset
}

// httpStart is how every HTTP/1 response begins.
const httpStart = "HTTP/"

func (p *fetchProgress) note(change func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	change()
}

func (p *fetchProgress) trace(ctx context.Context) context.Context {
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		TLSHandshakeDone: func(_ tls.ConnectionState, err error) {
			p.note(func() { p.handshaken = err == nil })
		},
		GotFirstResponseByte: func() { p.note(func() { p.answered = true }) },
	})
}

// watch notes that conn is connected, and what comes from it.
func (p *fetchProgress) watch(conn net.Conn) net.Conn {
	p.note(func() { p.connected = true })
	return &watchedConn{Conn: conn, progress: p}
}

type watchedConn struct {
	net.Conn
	progress *fetchProgress
}

func (c *watchedConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	c.progress.note(func() {
		if missing := len(httpStart) - len(c.progress.first); missing > 0 {
			c.progress.first = append(c.progress.first, b[:min(n, missing)]...)
		}
		c.progress.closed = c.progress.closed || endedByPeer(err)
	})
	return n, err
}

func (c *watchedConn) Write(b []byte) (int, error) {
	n, err := c.Conn.Write(b)
	c.progress.note(func() { c.progress.closed = c.progress.closed || endedByPeer(err) })
	return n, err
}

// explain turns the error of a request into what the target did. An error that
// says nothing about the target is returned as it is.
func (p *fetchProgress) explain(err error) error {
	if certificateRefused(err) {
		return ErrTLSCertUntrusted
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	code := p.code(err)
	if code == "" {
		return err
	}
	// Not the whole url.Error: it repeats the requested URL, which may hold secrets.
	if request, ok := errors.AsType[*url.Error](err); ok {
		err = request.Err
	}
	return &TargetError{Code: code, Err: err}
}

// certificateRefused: the connection would work without the verification.
func certificateRefused(err error) bool {
	// The library wraps what the verification says in this type, also where the
	// system's own verifier gives an error without one.
	if _, ok := errors.AsType[*tls.CertificateVerificationError](err); ok {
		return true
	}
	var unknownAuth x509.UnknownAuthorityError
	var hostErr x509.HostnameError
	var certInvalid x509.CertificateInvalidError
	return errors.As(err, &unknownAuth) || errors.As(err, &hostErr) || errors.As(err, &certInvalid)
}

// code is empty for an error that says nothing about the target.
func (p *fetchProgress) code(err error) string {
	kind := errnoKindIn(err)
	switch {
	case kind == errnoRefused:
		return CodeTargetRefused
	case kind == errnoUnreachable:
		return CodeTargetUnreachable
	case kind == errnoTimeout || isTimeout(err):
		switch {
		case !p.connected:
			return CodeTargetTimeout
		case p.startsUnlikeHTTP(): // such as a telnet prompt, which has no line end
			return CodeTargetNotHTTP
		}
		return CodeTargetResponseTimeout
	case errors.Is(err, context.Canceled):
		return ""
	case !p.connected:
		if kind == errnoClosed {
			return CodeTargetConnectionClosed
		}
		return "" // such as no free socket on this computer
	case p.secure && !p.handshaken:
		if endedByPeer(err) {
			return CodeTargetConnectionClosed
		}
		return CodeTargetTLSFailed
	case isTLSAlert(err):
		return CodeTargetTLSFailed
	case p.startsUnlikeHTTP():
		return CodeTargetNotHTTP
	case p.closed || endedByPeer(err):
		return CodeTargetConnectionClosed
	case p.answered:
		return CodeTargetNotHTTP // it answered, and net/http cannot read that
	}
	// Connected, no answer, no timeout: net/http has an error without a type for a
	// connection that ends before the request is sent.
	return CodeTargetConnectionClosed
}

func (p *fetchProgress) startsUnlikeHTTP() bool {
	return !p.secure && len(p.first) > 0 && !bytes.HasPrefix([]byte(httpStart), p.first)
}

func isTimeout(err error) bool {
	netErr, ok := errors.AsType[net.Error](err)
	return ok && netErr.Timeout() || errors.Is(err, context.DeadlineExceeded)
}

// isTLSAlert: the device refused the secure connection after the handshake, as TLS
// 1.3 does when it wants a client certificate. crypto/tls has no exported type for an
// alert that was received; it is the only one to use this Op.
func isTLSAlert(err error) bool {
	op, ok := errors.AsType[*net.OpError](err)
	return ok && op.Op == "remote error"
}

func endedByPeer(err error) bool {
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errnoKindIn(err) == errnoClosed
}

type errnoKind int

const (
	errnoOther errnoKind = iota
	errnoTimeout
	errnoRefused
	errnoUnreachable
	errnoClosed
)

func errnoKindIn(err error) errnoKind {
	if number, ok := errors.AsType[syscall.Errno](err); ok {
		return systemErrnoKind(number)
	}
	return errnoOther
}

// windowsErrnoKind reads the numbers of Windows Sockets, and those of the system
// that a finished overlapped call may return in their place. It has no build tag, so
// that it is tested on every platform.
func windowsErrnoKind(number uintptr) errnoKind {
	switch number {
	case 10060, // WSAETIMEDOUT
		121: // ERROR_SEM_TIMEOUT
		return errnoTimeout
	case 10061, // WSAECONNREFUSED
		1225: // ERROR_CONNECTION_REFUSED
		return errnoRefused
	case 10050, // WSAENETDOWN
		10051, // WSAENETUNREACH
		10064, // WSAEHOSTDOWN
		10065, // WSAEHOSTUNREACH
		1231,  // ERROR_NETWORK_UNREACHABLE
		1232:  // ERROR_HOST_UNREACHABLE
		return errnoUnreachable
	case 10052, // WSAENETRESET
		10053, // WSAECONNABORTED
		10054, // WSAECONNRESET
		10058, // WSAESHUTDOWN
		64,    // ERROR_NETNAME_DELETED
		1236:  // ERROR_CONNECTION_ABORTED
		return errnoClosed
	}
	return errnoOther
}
