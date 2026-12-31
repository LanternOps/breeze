package mtls

import (
	"crypto/tls"
	"net/http"
	"sync"
)

// ClientCertSource is the process's single holder for the agent's active mTLS
// client certificate (#14579). Every control-plane client that presents the
// certificate derives its TLS config from TLSConfig, whose
// GetClientCertificate reads the holder at handshake time, so a promotion
// stored here reaches every one of them without rebuilding it.
//
// Only an ACTIVE certificate belongs here. A pending certificate is presented
// solely by the one-off confirmation client and is stored only after the
// server has confirmed it.
type ClientCertSource struct {
	template *tls.Config

	mu   sync.RWMutex
	cert *tls.Certificate
	gen  uint64
}

// NewClientCertSource returns a holder with no certificate. template (may be
// nil) supplies every other TLS setting (for example RootCAs); its
// Certificates and GetClientCertificate are ignored.
func NewClientCertSource(template *tls.Config) *ClientCertSource {
	var t *tls.Config
	if template != nil {
		t = template.Clone()
	}
	return &ClientCertSource{template: t}
}

// Store makes cert the certificate presented by every new handshake. A nil
// cert means "present none". Each call starts a new generation. Callers store
// only a certificate the server has made active, never a pending one.
func (s *ClientCertSource) Store(cert *tls.Certificate) {
	s.mu.Lock()
	s.cert = cert
	s.gen++
	s.mu.Unlock()
}

// StorePEM parses certPEM/keyPEM and stores the pair. On a parse error the
// held certificate is left unchanged.
func (s *ClientCertSource) StorePEM(certPEM, keyPEM string) error {
	cert, err := LoadClientCert(certPEM, keyPEM)
	if err != nil {
		return err
	}
	s.Store(cert)
	return nil
}

// Current returns the held certificate, or nil when there is none.
func (s *ClientCertSource) Current() *tls.Certificate {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cert
}

// Generation counts Store calls; a transport compares it to notice that its
// pooled connections were authenticated with a replaced certificate.
func (s *ClientCertSource) Generation() uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.gen
}

// TLSConfig returns a new client config that presents whatever certificate
// the holder has when each handshake happens. Clones of it (net/http and the
// ECH dialer clone their config) keep the callback, so they follow the holder
// too.
func (s *ClientCertSource) TLSConfig() *tls.Config {
	var cfg *tls.Config
	if s.template != nil {
		cfg = s.template.Clone()
	} else {
		cfg = &tls.Config{}
	}
	cfg.Certificates = nil
	if cfg.MinVersion < tls.VersionTLS12 {
		cfg.MinVersion = tls.VersionTLS12
	}
	cfg.GetClientCertificate = s.getClientCertificate
	return cfg
}

// getClientCertificate mirrors crypto/tls's choice for a config with a single
// entry in Certificates: present it when the server's request can accept it,
// otherwise present nothing. An empty Certificate means "no certificate".
func (s *ClientCertSource) getClientCertificate(cri *tls.CertificateRequestInfo) (*tls.Certificate, error) {
	cert := s.Current()
	if cert == nil {
		return new(tls.Certificate), nil
	}
	if err := cri.SupportsCertificate(cert); err != nil {
		return new(tls.Certificate), nil
	}
	return cert, nil
}

// RotatingTransport serves requests from a transport built over the source's
// TLSConfig and replaces that transport the first time it is used after the
// source's certificate changes. A pooled keep-alive connection was
// authenticated with the certificate that was current when it was dialed, so
// without this a client could keep presenting a replaced certificate on
// reused connections long after the promotion.
//
// The replaced transport's idle connections are closed at the swap; one that
// was still carrying a request finishes it and then idles out in a transport
// nothing uses any more.
type RotatingTransport struct {
	src   *ClientCertSource
	build func(*tls.Config) *http.Transport

	mu  sync.Mutex
	cur *http.Transport
	gen uint64
}

// NewRotatingTransport returns a RotatingTransport. build receives a fresh
// src.TLSConfig() each time a transport is (re)built and must return a
// non-nil transport.
func NewRotatingTransport(src *ClientCertSource, build func(*tls.Config) *http.Transport) *RotatingTransport {
	return &RotatingTransport{src: src, build: build}
}

func (t *RotatingTransport) current() *http.Transport {
	t.mu.Lock()
	defer t.mu.Unlock()
	// Read under t.mu so a caller holding an older generation cannot replace
	// a transport another caller just built for a newer one.
	gen := t.src.Generation()
	if t.cur != nil && t.gen == gen {
		return t.cur
	}
	old := t.cur
	t.cur, t.gen = t.build(t.src.TLSConfig()), gen
	if old != nil {
		old.CloseIdleConnections()
	}
	return t.cur
}

// RoundTrip implements http.RoundTripper.
func (t *RotatingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return t.current().RoundTrip(req)
}

// CloseIdleConnections closes the current transport's idle connections.
func (t *RotatingTransport) CloseIdleConnections() {
	t.mu.Lock()
	cur := t.cur
	t.mu.Unlock()
	if cur != nil {
		cur.CloseIdleConnections()
	}
}
