package mtls_test

import (
	"crypto/tls"
	"net/http"
	"sync"
	"testing"

	"github.com/breeze-rmm/agent/internal/ech"
	"github.com/breeze-rmm/agent/internal/mtls"
	"github.com/breeze-rmm/agent/internal/mtls/mtlstest"
)

func plainTransport(cfg *tls.Config) *http.Transport {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = cfg
	tr.ForceAttemptHTTP2 = true
	return tr
}

// A config built once, before a promotion, presents the promoted certificate
// on its next new connection: the certificate is read at handshake time, not
// captured when the config is built (#14579).
func TestClientCertSourceConfigFollowsStore(t *testing.T) {
	a := mtlstest.NewCert(t, "A")
	b := mtlstest.NewCert(t, "B")
	srv := mtlstest.NewServer(t, true, false)

	src := mtls.NewClientCertSource(srv.ClientTemplate())
	src.Store(a.TLS)
	cfg := src.TLSConfig()
	clone := cfg.Clone()

	srv.ExpectPresented(t, &http.Client{Transport: plainTransport(cfg)}, a, "before promotion")

	src.Store(b.TLS)
	srv.AcceptOnly(b)
	// Fresh transports, same configs built before the promotion.
	srv.ExpectPresented(t, &http.Client{Transport: plainTransport(cfg)}, b, "config built before promotion")
	srv.ExpectPresented(t, &http.Client{Transport: plainTransport(clone)}, b, "clone of that config")
}

// The shared ECH dialer clones the config on every attempt; the clone must
// keep reading the holder.
func TestClientCertSourceSurvivesECHTransport(t *testing.T) {
	a := mtlstest.NewCert(t, "A")
	b := mtlstest.NewCert(t, "B")
	srv := mtlstest.NewServer(t, true, false)

	src := mtls.NewClientCertSource(srv.ClientTemplate())
	src.Store(a.TLS)
	cfg := src.TLSConfig()
	srv.ExpectPresented(t, &http.Client{Transport: ech.NewTransport(cfg)}, a, "ECH transport before promotion")

	src.Store(b.TLS)
	srv.AcceptOnly(b)
	srv.ExpectPresented(t, &http.Client{Transport: ech.NewTransport(cfg)}, b, "ECH transport after promotion")
}

// An empty holder presents no certificate, exactly like the nil config the
// agent used to run with while bearer-only.
func TestClientCertSourceEmptyPresentsNothing(t *testing.T) {
	srv := mtlstest.NewServer(t, false, false)
	src := mtls.NewClientCertSource(srv.ClientTemplate())

	if err := mtlstest.Get(&http.Client{Transport: plainTransport(src.TLSConfig())}, srv.URL); err != nil {
		t.Fatalf("request: %v", err)
	}
	if got, _ := srv.Last(); got != nil {
		t.Fatalf("empty holder presented %s", mtlstest.Describe(got))
	}
}

func TestClientCertSourceTLSConfigFloorsMinVersion(t *testing.T) {
	src := mtls.NewClientCertSource(&tls.Config{MinVersion: tls.VersionTLS10})
	if got := src.TLSConfig().MinVersion; got != tls.VersionTLS12 {
		t.Fatalf("MinVersion = %x, want TLS 1.2", got)
	}
	if got := mtls.NewClientCertSource(&tls.Config{MinVersion: tls.VersionTLS13}).TLSConfig().MinVersion; got != tls.VersionTLS13 {
		t.Fatalf("a stricter template MinVersion was lowered to %x", got)
	}
}

func TestClientCertSourceStorePEMKeepsCertOnError(t *testing.T) {
	a := mtlstest.NewCert(t, "A")
	src := mtls.NewClientCertSource(nil)
	if err := src.StorePEM(a.CertPEM, a.KeyPEM); err != nil {
		t.Fatalf("StorePEM: %v", err)
	}
	gen := src.Generation()
	if err := src.StorePEM("not a cert", "not a key"); err == nil {
		t.Fatal("StorePEM accepted garbage")
	}
	if src.Current() == nil || src.Generation() != gen {
		t.Fatal("a failed StorePEM replaced the held certificate")
	}
}

// An idle keep-alive connection authenticated with A must not carry a
// request after B is promoted, over HTTP/1.1 and HTTP/2.
func TestRotatingTransportDoesNotReuseConnectionAfterPromotion(t *testing.T) {
	for _, h2 := range []bool{false, true} {
		name := "http1"
		if h2 {
			name = "http2"
		}
		t.Run(name, func(t *testing.T) {
			a := mtlstest.NewCert(t, "A")
			b := mtlstest.NewCert(t, "B")
			srv := mtlstest.NewServer(t, true, h2)
			src := mtls.NewClientCertSource(srv.ClientTemplate())
			src.Store(a.TLS)
			client := &http.Client{Transport: mtls.NewRotatingTransport(src, plainTransport)}

			major := 1
			if h2 {
				major = 2
			}
			srv.ExpectProto(t, client, a, major, "first request")
			srv.ExpectProto(t, client, a, major, "second request before promotion")
			if n := srv.Conns(); n != 1 {
				t.Fatalf("connections before promotion = %d, want 1 (keep-alive reuse is the precondition)", n)
			}

			src.Store(b.TLS)
			srv.ExpectProto(t, client, b, major, "first request after promotion")
			if n := srv.Conns(); n != 2 {
				t.Fatalf("connections after promotion = %d, want 2", n)
			}
		})
	}
}

// A short-lived certificate rotated twice in a row: every client ends on the
// newest certificate and a server that accepts only it is reachable.
func TestRotatingTransportFollowsBackToBackRotations(t *testing.T) {
	a := mtlstest.ShortLived(t, "A")
	b := mtlstest.ShortLived(t, "B")
	c := mtlstest.ShortLived(t, "C")
	srv := mtlstest.NewServer(t, true, false)
	src := mtls.NewClientCertSource(srv.ClientTemplate())
	src.Store(a.TLS)
	client := &http.Client{Transport: mtls.NewRotatingTransport(src, plainTransport)}
	srv.ExpectPresented(t, client, a, "before rotations")

	src.Store(b.TLS)
	src.Store(c.TLS)
	srv.AcceptOnly(c)
	srv.ExpectPresented(t, client, c, "after two rotations")

	srv.AcceptOnly(b)
	srv.ExpectRefused(t, client, "client on the intermediate certificate B")
}

// Requests racing promotions: no data race, every request succeeds, and once
// the promotions stop the client presents the last certificate.
func TestRotatingTransportConcurrentPromotions(t *testing.T) {
	certs := []mtlstest.Cert{mtlstest.NewCert(t, "A"), mtlstest.NewCert(t, "B"), mtlstest.NewCert(t, "C")}
	srv := mtlstest.NewServer(t, true, true)
	src := mtls.NewClientCertSource(srv.ClientTemplate())
	src.Store(certs[0].TLS)
	client := &http.Client{Transport: mtls.NewRotatingTransport(src, plainTransport)}

	var wg sync.WaitGroup
	errs := make(chan error, 64)
	for range 4 {
		wg.Go(func() {
			for range 15 {
				if err := mtlstest.Get(client, srv.URL); err != nil {
					errs <- err
					return
				}
			}
		})
	}
	for i := range 30 {
		src.Store(certs[i%len(certs)].TLS)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("request during promotions: %v", err)
	}

	last := certs[29%len(certs)]
	srv.AcceptOnly(last)
	srv.ExpectPresented(t, client, last, "after concurrent promotions")
}
