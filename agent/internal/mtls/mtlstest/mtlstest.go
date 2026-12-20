// Package mtlstest is a test-only rig for proving which client certificate an
// agent HTTP client presents (#14579). Only _test files import it, so it is
// never linked into an agent binary.
package mtlstest

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// Cert is a throwaway self-signed client certificate.
type Cert struct {
	CertPEM string
	KeyPEM  string
	TLS     *tls.Certificate
}

// DER returns the leaf certificate's raw DER.
func (c Cert) DER() []byte { return c.TLS.Certificate[0] }

// NewCert issues a self-signed ECDSA P-256 client certificate named cn that
// is valid for the next day.
func NewCert(t testing.TB, cn string) Cert {
	t.Helper()
	now := time.Now()
	return NewCertValid(t, cn, now.Add(-time.Hour), now.Add(24*time.Hour))
}

// NewCertValid issues a self-signed ECDSA P-256 client certificate named cn,
// valid for the given window.
func NewCertValid(t testing.TB, cn string, notBefore, notAfter time.Time) Cert {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		t.Fatalf("serial: %v", err)
	}
	template := x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: cn},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create certificate: %v", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	certPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
	keyPEM := string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}))
	pair, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil {
		t.Fatalf("key pair: %v", err)
	}
	return Cert{CertPEM: certPEM, KeyPEM: keyPEM, TLS: &pair}
}

// ShortLived issues a certificate that is valid for one minute from now.
func ShortLived(t testing.TB, cn string) Cert {
	t.Helper()
	now := time.Now()
	return NewCertValid(t, cn, now.Add(-time.Minute), now.Add(time.Minute))
}

// Server is an HTTPS test server that records the client certificate each
// request arrived with and how many TLS connections were accepted.
type Server struct {
	*httptest.Server

	mu       sync.Mutex
	accept   [][]byte // nil = accept any presented certificate
	required bool
	seen     [][]byte // per request: leaf DER, nil when none was presented
	conns    int
}

// NewServer starts a TLS server. require=true refuses handshakes with no
// client certificate; require=false records "none" for them instead.
// EnableHTTP2 selects HTTP/2 when the client offers it.
func NewServer(t testing.TB, require, enableHTTP2 bool) *Server {
	t.Helper()
	s := &Server{required: require}
	s.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var leaf []byte
		if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
			leaf = r.TLS.PeerCertificates[0].Raw
		}
		_, _ = io.Copy(io.Discard, r.Body)
		s.mu.Lock()
		s.seen = append(s.seen, leaf)
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{}`)
	}))
	s.EnableHTTP2 = enableHTTP2
	clientAuth := tls.RequestClientCert
	if require {
		clientAuth = tls.RequireAnyClientCert
	}
	s.TLS = &tls.Config{
		ClientAuth: clientAuth,
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.accept == nil {
				return nil
			}
			if len(raw) == 0 {
				return errors.New("mtlstest: no client certificate")
			}
			for _, ok := range s.accept {
				if bytes.Equal(raw[0], ok) {
					return nil
				}
			}
			return errors.New("mtlstest: client certificate not accepted")
		},
	}
	s.Config.ConnState = func(_ net.Conn, st http.ConnState) {
		if st == http.StateNew {
			s.mu.Lock()
			s.conns++
			s.mu.Unlock()
		}
	}
	s.StartTLS()
	t.Cleanup(s.Close)
	return s
}

// AcceptOnly makes the server refuse every handshake whose certificate is not
// one of certs. No arguments restores "accept any".
func (s *Server) AcceptOnly(certs ...Cert) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(certs) == 0 {
		s.accept = nil
		return
	}
	s.accept = s.accept[:0:0]
	for _, c := range certs {
		s.accept = append(s.accept, c.DER())
	}
}

// RootCAs trusts exactly this server's certificate.
func (s *Server) RootCAs() *x509.CertPool {
	pool := x509.NewCertPool()
	pool.AddCert(s.Certificate())
	return pool
}

// ClientTemplate is a client TLS template that trusts this server.
func (s *Server) ClientTemplate() *tls.Config {
	return &tls.Config{RootCAs: s.RootCAs()}
}

// Last returns the certificate the most recent request carried (nil = none)
// and whether any request arrived.
func (s *Server) Last() ([]byte, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.seen) == 0 {
		return nil, false
	}
	return s.seen[len(s.seen)-1], true
}

// Requests returns how many requests reached the handler.
func (s *Server) Requests() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.seen)
}

// Conns returns how many TCP connections the server accepted.
func (s *Server) Conns() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conns
}

// Get issues GET url on c and drains the response, returning its error.
func Get(c *http.Client, url string) error {
	resp, err := c.Get(url)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.Body.Close()
}

// ExpectPresented fails t unless a GET on c succeeds and the server saw want.
func (s *Server) ExpectPresented(t testing.TB, c *http.Client, want Cert, what string) {
	t.Helper()
	if err := Get(c, s.URL); err != nil {
		t.Fatalf("%s: request failed: %v", what, err)
	}
	got, _ := s.Last()
	if !bytes.Equal(got, want.DER()) {
		t.Fatalf("%s: server saw %s, want %s", what, describe(got), want.TLS.Leaf.Subject.CommonName)
	}
}

// ExpectRefused fails t unless a GET on c, over a new connection, is refused
// at the handshake: the request fails and never reaches the handler.
func (s *Server) ExpectRefused(t testing.TB, c *http.Client, what string) {
	t.Helper()
	c.CloseIdleConnections() // the server checks the certificate only at the handshake
	before, conns := s.Requests(), s.Conns()
	if err := Get(c, s.URL); err == nil {
		t.Fatalf("%s: a server that does not accept this certificate served the request", what)
	}
	if s.Requests() != before {
		t.Fatalf("%s: the request failed but reached the handler; it was not a handshake refusal", what)
	}
	if s.Conns() == conns {
		t.Fatalf("%s: no connection reached the server; the failure was not a refusal by it", what)
	}
}

// ExpectProto fails t unless a GET on c succeeds over HTTP major version
// major and presents want.
func (s *Server) ExpectProto(t testing.TB, c *http.Client, want Cert, major int, what string) {
	t.Helper()
	resp, err := c.Get(s.URL)
	if err != nil {
		t.Fatalf("%s: request failed: %v", what, err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.ProtoMajor != major {
		t.Fatalf("%s: protocol HTTP/%d, want HTTP/%d", what, resp.ProtoMajor, major)
	}
	got, _ := s.Last()
	if !bytes.Equal(got, want.DER()) {
		t.Fatalf("%s: server saw %s, want %s", what, describe(got), want.TLS.Leaf.Subject.CommonName)
	}
}

func describe(der []byte) string {
	if der == nil {
		return "no client certificate"
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return "an unparseable certificate"
	}
	return "certificate " + leaf.Subject.CommonName
}

// Describe names the certificate in der for failure messages.
func Describe(der []byte) string { return describe(der) }
