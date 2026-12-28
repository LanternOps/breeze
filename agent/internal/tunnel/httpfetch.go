package tunnel

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// ErrTLSCertUntrusted is returned by Fetch when the target presents a
// certificate that fails verification (self-signed / unknown CA / bad host)
// and the session did not opt into skipping verification. Every other failure
// of the target is a *TargetError.
var ErrTLSCertUntrusted = errors.New("tls_cert_untrusted")

// FetchRequest is one proxied HTTP request to a LAN target.
type FetchRequest struct {
	Scheme  string              // "http" | "https" (derived from target port if empty)
	Host    string              // target IP/host
	Port    int                 // target port
	Method  string              // GET/POST/...
	Path    string              // path + raw query, e.g. "/admin/index.html?x=1"
	Headers map[string][]string // forwarded request headers (already filtered by caller)
	Body    []byte              // request body (may be nil)
	// SkipTLSVerify disables TLS certificate verification for this request.
	// Set per-session for known self-signed embedded LAN devices. Default false.
	SkipTLSVerify bool
	// DialIP is the numeric address the connection is made to: the address
	// the caller validated for Host. Host still supplies the URL, the Host
	// header and the TLS server name. It may be empty only when Host is itself
	// a numeric address; Fetch never resolves a host name.
	DialIP string
}

// FetchResponse holds the proxied response.
type FetchResponse struct {
	Status    int
	Headers   map[string][]string
	Body      []byte // capped at maxBody bytes
	Truncated bool   // true when the response body exceeded maxBody
}

// hopByHop lists headers that must not be forwarded in either direction.
var hopByHop = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
}

// Fetch performs the one-shot HTTP/HTTPS request described by req.
// timeout caps total round-trip time; maxBody caps response bytes read
// (the response is marked Truncated if the body exceeded the cap).
//
// When the target is the reason that there is no response, the error is a
// *TargetError or ErrTLSCertUntrusted. A request that Fetch refuses itself, and
// a failure that says nothing about the target, stay plain errors.
func Fetch(ctx context.Context, req FetchRequest, timeout time.Duration, maxBody int64) (*FetchResponse, error) {
	return fetchVia(ctx, req, timeout, maxBody, (&net.Dialer{Timeout: timeout}).DialContext)
}

type dialFunc func(ctx context.Context, network, address string) (net.Conn, error)

func fetchVia(ctx context.Context, req FetchRequest, timeout time.Duration, maxBody int64, dial dialFunc) (*FetchResponse, error) {
	scheme := req.Scheme
	if scheme == "" {
		if req.Port == 443 {
			scheme = "https"
		} else {
			scheme = "http"
		}
	}

	// SECURITY: build the URL with net/url and pin the host to req.Host.
	// A browser-supplied path like "@evil.com/x" or "//evil.com/x" would, if
	// string-concatenated, re-parse so the host becomes evil.com — bypassing the
	// destination checks (which only validated req.Host). Reject anything
	// that is not a plain relative path before constructing the request.
	if !strings.HasPrefix(req.Path, "/") {
		return nil, fmt.Errorf("path must start with /")
	}
	ref, err := url.Parse(req.Path)
	if err != nil {
		return nil, err
	}
	if ref.IsAbs() || ref.Host != "" || ref.User != nil || ref.Scheme != "" {
		return nil, fmt.Errorf("path must be a relative path, not a URL")
	}
	u := &url.URL{
		Scheme:   scheme,
		Host:     net.JoinHostPort(req.Host, strconv.Itoa(req.Port)),
		Path:     ref.Path,
		RawPath:  ref.RawPath, // preserve %2F etc. — device APIs may distinguish encoded slashes
		RawQuery: ref.RawQuery,
	}
	// Defense-in-depth: the constructed URL must still target exactly req.Host
	// with no userinfo component.
	if u.User != nil || !strings.EqualFold(u.Hostname(), req.Host) {
		return nil, fmt.Errorf("refusing to fetch: host/userinfo mismatch")
	}

	var bodyReader io.Reader
	if len(req.Body) > 0 {
		bodyReader = bytes.NewReader(req.Body)
	}

	hreq, err := http.NewRequestWithContext(ctx, req.Method, u.String(), bodyReader)
	if err != nil {
		return nil, err
	}

	for k, vs := range req.Headers {
		if hopByHop[strings.ToLower(k)] {
			continue
		}
		for _, v := range vs {
			hreq.Header.Add(k, v)
		}
	}

	dialIP := req.DialIP
	if dialIP == "" {
		dialIP = req.Host
	}
	if net.ParseIP(dialIP) == nil {
		return nil, fmt.Errorf("invalid dial address: a checked numeric address is required")
	}
	dialAddr := net.JoinHostPort(dialIP, strconv.Itoa(req.Port))
	progress := &fetchProgress{secure: scheme == "https"}
	hreq = hreq.WithContext(progress.trace(hreq.Context()))
	dialContext := func(ctx context.Context, network, _ string) (net.Conn, error) {
		conn, err := dial(ctx, network, dialAddr)
		if err != nil {
			return nil, err
		}
		return progress.watch(conn), nil
	}

	client := &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			DialContext: dialContext,
			// TLS verification is ON by default. It is disabled only when the
			// owning tunnel session explicitly opted in (req.SkipTLSVerify) for a
			// known self-signed embedded LAN device — a per-session, audited choice.
			TLSClientConfig:   &tls.Config{InsecureSkipVerify: req.SkipTLSVerify}, //nolint:gosec
			DisableKeepAlives: true,
			Proxy:             nil,
		},
		// Do not auto-follow redirects — the API layer rewrites Location headers.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}

	resp, err := client.Do(hreq)
	if err != nil {
		return nil, progress.explain(err)
	}
	defer resp.Body.Close()

	// Read up to maxBody+1 bytes so we can detect truncation.
	limited := io.LimitReader(resp.Body, maxBody+1)
	b, err := io.ReadAll(limited)
	if err != nil {
		return nil, progress.explain(err)
	}
	truncated := int64(len(b)) > maxBody
	if truncated {
		b = b[:maxBody]
	}

	outHeaders := make(map[string][]string)
	for k, vs := range resp.Header {
		if hopByHop[strings.ToLower(k)] {
			continue
		}
		outHeaders[k] = vs
	}

	return &FetchResponse{
		Status:    resp.StatusCode,
		Headers:   outHeaders,
		Body:      b,
		Truncated: truncated,
	}, nil
}
