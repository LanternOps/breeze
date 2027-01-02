package heartbeat

import (
	"net/http"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/spf13/viper"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/ech"
	"github.com/breeze-rmm/agent/internal/mtls"
	"github.com/breeze-rmm/agent/internal/mtls/mtlstest"
)

// #14579: a confirmed mTLS renewal must reach every agent client that presents
// the certificate, not only the heartbeat and the WebSocket. These tests run
// the real renewal flow against the mock renewal routes and then check, on an
// HTTPS server that requires and records the client certificate, what the
// heartbeat client and an auxiliary client built once at startup present.
//
// The auxiliary client here is built exactly like the UniFi collector and
// workspace-index clients (mtls.NewRotatingTransport over ech.NewTransport);
// agentapp's tests cover the real constructors.

type rotationRig struct {
	renewal *mtlsRenewalServer
	tls     *mtlstest.Server
	src     *mtls.ClientCertSource
	h       *Heartbeat
	aux     *http.Client
}

// newRotationRig wires a heartbeat whose active certificate is active (nil =
// none loaded, as at a bearer-only start) to a shared holder, the way
// agentapp's startup does.
func newRotationRig(t *testing.T, active *mtlstest.Cert, requireClientCert bool) *rotationRig {
	t.Helper()
	r := &rotationRig{renewal: newMTLSRenewalServer(t)}
	r.tls = mtlstest.NewServer(t, requireClientCert, false)
	r.h, _ = newMTLSTestHeartbeat(t, r.renewal.URL)

	r.src = mtls.NewClientCertSource(r.tls.ClientTemplate())
	if active != nil {
		r.h.config.MtlsCertPEM = active.CertPEM
		r.h.config.MtlsKeyPEM = active.KeyPEM
		r.h.config.MtlsCertExpires = active.TLS.Leaf.NotAfter.UTC().Format(time.RFC3339)
		r.src.Store(active.TLS)
	}
	r.h.certSource = r.src
	r.h.client = newHeartbeatHTTPClient(r.src.TLSConfig())
	r.aux = &http.Client{Transport: mtls.NewRotatingTransport(r.src, ech.NewTransport)}
	return r
}

func (r *rotationRig) issue(next mtlstest.Cert) {
	r.renewal.mu.Lock()
	r.renewal.renewCertPEM, r.renewal.renewKeyPEM = next.CertPEM, next.KeyPEM
	r.renewal.mu.Unlock()
}

func (r *rotationRig) expectRefused(t *testing.T, c *http.Client, what string) {
	t.Helper()
	r.tls.ExpectRefused(t, c, what)
}

func TestConfirmedRenewalReachesAuxiliaryClients(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		name := "confirmed"
		if legacy {
			name = "legacy-immediate"
		}
		t.Run(name, func(t *testing.T) {
			a := mtlstest.NewCert(t, "A")
			b := mtlstest.NewCert(t, "B")
			r := newRotationRig(t, &a, true)
			r.issue(b)
			r.renewal.legacyRenewResponse = legacy

			// Keep-alive connections opened with A on both clients.
			before := r.h.httpClient()
			r.tls.ExpectPresented(t, before, a, "heartbeat before renewal")
			r.tls.ExpectPresented(t, r.aux, a, "auxiliary before renewal")
			r.tls.ExpectPresented(t, r.aux, a, "auxiliary keep-alive before renewal")
			connsBefore := r.tls.Conns()

			r.h.handleCertRenewal()
			if r.h.config.MtlsCertPEM != b.CertPEM {
				t.Fatal("the renewal did not promote B; the rig is not exercising a promotion")
			}

			r.tls.AcceptOnly(b)
			r.tls.ExpectPresented(t, r.h.httpClient(), b, "heartbeat after renewal")
			r.tls.ExpectPresented(t, r.aux, b, "auxiliary after renewal (not rebuilt)")
			r.tls.ExpectPresented(t, before, b, "pre-renewal heartbeat client on a new connection")
			if got := r.tls.Conns() - connsBefore; got != 3 {
				t.Fatalf("new connections after renewal = %d, want 3: a keep-alive connection opened with A was reused", got)
			}

			r.tls.AcceptOnly(a)
			r.expectRefused(t, r.h.httpClient(), "heartbeat")
			r.expectRefused(t, r.aux, "auxiliary")
		})
	}
}

// A pending certificate is presented only by the one-off confirmation client:
// while confirmation is in flight every other client still presents A.
func TestPendingCertificateNotPresentedByAuxiliaryClients(t *testing.T) {
	a := mtlstest.NewCert(t, "A")
	b := mtlstest.NewCert(t, "B")
	r := newRotationRig(t, &a, true)
	r.issue(b)

	// Written by the server's handler goroutine, read by the test goroutine.
	var probeMu sync.Mutex
	var duringConfirm []string
	probes := 0
	r.renewal.onConfirm = func() {
		probeMu.Lock()
		defer probeMu.Unlock()
		r.tls.AcceptOnly() // record, do not refuse
		for what, c := range map[string]*http.Client{"heartbeat": r.h.httpClient(), "auxiliary": r.aux} {
			probes++
			c.CloseIdleConnections()
			if err := mtlstest.Get(c, r.tls.URL); err != nil {
				duringConfirm = append(duringConfirm, what+": "+err.Error())
				continue
			}
			if got, _ := r.tls.Last(); string(got) != string(a.DER()) {
				duringConfirm = append(duringConfirm, what+" presented "+mtlstest.Describe(got)+" while B was still pending")
			}
		}
	}

	// First attempt: the server refuses confirmation, so B stays pending.
	r.renewal.confirmStatus = http.StatusInternalServerError
	r.h.handleCertRenewal()
	if r.h.config.PendingMTLSCertificate != b.CertPEM {
		t.Fatal("B was not left pending after a refused confirmation")
	}
	r.tls.ExpectPresented(t, r.aux, a, "auxiliary with B pending")
	r.tls.ExpectPresented(t, r.h.httpClient(), a, "heartbeat with B pending")

	// Retry succeeds.
	r.renewal.confirmStatus = 0
	r.h.reconcilePendingMTLSCert()
	if r.h.config.MtlsCertPEM != b.CertPEM {
		t.Fatal("the retried confirmation did not promote B")
	}
	probeMu.Lock()
	defer probeMu.Unlock()
	if probes != 4 {
		t.Fatalf("clients probed during confirmation = %d, want 4 (2 clients x 2 confirm attempts): the check did not run", probes)
	}
	for _, msg := range duringConfirm {
		t.Error(msg)
	}
	r.tls.ExpectPresented(t, r.aux, b, "auxiliary after confirmation")
}

// Startup with an expired certificate runs bearer-only (nothing in the
// holder); the heartbeat's recovery renewal then promotes a new certificate,
// and auxiliary clients built at that bearer-only start present it.
func TestRecoveredCertificateReachesClientsBuiltBearerOnly(t *testing.T) {
	expired := mtlstest.NewCertValid(t, "expired", time.Now().Add(-72*time.Hour), time.Now().Add(-48*time.Hour))
	fresh := mtlstest.NewCert(t, "recovered")
	r := newRotationRig(t, nil, false)
	r.h.config.MtlsCertPEM = expired.CertPEM
	r.h.config.MtlsKeyPEM = expired.KeyPEM
	r.h.config.MtlsCertExpires = expired.TLS.Leaf.NotAfter.UTC().Format(time.RFC3339)
	r.issue(fresh)

	for what, c := range map[string]*http.Client{"heartbeat": r.h.httpClient(), "auxiliary": r.aux} {
		if err := mtlstest.Get(c, r.tls.URL); err != nil {
			t.Fatalf("%s bearer-only request: %v", what, err)
		}
		if got, _ := r.tls.Last(); got != nil {
			t.Fatalf("%s presented %s while running bearer-only on an expired certificate", what, mtlstest.Describe(got))
		}
	}

	r.h.maybeSelfInitiateCertRenewal()
	if _, _, challenge := r.renewal.counts(); challenge != 1 {
		t.Fatalf("recovery challenge calls = %d, want 1: not the expired-certificate recovery path", challenge)
	}
	if r.h.config.MtlsCertPEM != fresh.CertPEM {
		t.Fatal("recovery did not promote the new certificate")
	}

	r.tls.AcceptOnly(fresh)
	r.tls.ExpectPresented(t, r.h.httpClient(), fresh, "heartbeat after recovery")
	r.tls.ExpectPresented(t, r.aux, fresh, "auxiliary built bearer-only, after recovery")
}

// A short-lived certificate rotated twice in a row: clients end on the newest
// certificate; the intermediate one is retired too.
func TestShortLivedCertificateRotatedTwice(t *testing.T) {
	a := mtlstest.ShortLived(t, "A")
	b := mtlstest.ShortLived(t, "B")
	c := mtlstest.ShortLived(t, "C")
	r := newRotationRig(t, &a, true)
	r.tls.ExpectPresented(t, r.aux, a, "auxiliary before rotations")

	r.issue(b)
	r.h.handleCertRenewal()
	r.issue(c)
	r.h.handleCertRenewal()
	if r.h.config.MtlsCertPEM != c.CertPEM {
		t.Fatal("the second rotation did not promote C")
	}
	if renew, confirm, _ := r.renewal.counts(); renew != 2 || confirm != 2 {
		t.Fatalf("renew=%d confirm=%d, want 2 and 2", renew, confirm)
	}

	r.tls.AcceptOnly(c)
	r.tls.ExpectPresented(t, r.h.httpClient(), c, "heartbeat after two rotations")
	r.tls.ExpectPresented(t, r.aux, c, "auxiliary after two rotations")
	r.tls.AcceptOnly(b)
	r.expectRefused(t, r.aux, "auxiliary on the intermediate certificate")
	r.tls.AcceptOnly(a)
	r.expectRefused(t, r.aux, "auxiliary on the first certificate")
}

// NewWithVersion builds its client from the holder it is given, so a
// promotion stored there reaches the heartbeat client without a rebuild.
func TestNewWithVersionReadsTheSharedHolder(t *testing.T) {
	a := mtlstest.NewCert(t, "A")
	b := mtlstest.NewCert(t, "B")
	srv := mtlstest.NewServer(t, true, false)
	src := mtls.NewClientCertSource(srv.ClientTemplate())
	src.Store(a.TLS)

	h := newFullHeartbeat(t, &config.Config{AgentID: "agent-1", ServerURL: "http://127.0.0.1:1", AuthToken: "t"}, "test", nil, src)
	if h.clientCertSource() != src {
		t.Fatal("NewWithVersion did not keep the shared holder")
	}
	client := h.httpClient()
	srv.ExpectPresented(t, client, a, "heartbeat client")
	src.Store(b.TLS)
	client.CloseIdleConnections()
	srv.ExpectPresented(t, client, b, "same heartbeat client, new connection")
}

// A confirmed certificate whose local save fails is not promoted yet, so it
// must not reach the holder either: every client keeps presenting A until the
// retry promotes it.
func TestFailedPromotionSaveLeavesClientsOnCurrentCertificate(t *testing.T) {
	a := mtlstest.NewCert(t, "A")
	b := mtlstest.NewCert(t, "B")
	r := newRotationRig(t, &a, true)
	r.issue(b)
	cfgPath := viper.ConfigFileUsed()

	// Stage B durably (confirmation refused), then make the promotion's save
	// fail when the retried confirmation succeeds.
	r.renewal.confirmStatus = http.StatusInternalServerError
	r.h.handleCertRenewal()
	r.renewal.confirmStatus = 0
	viper.SetConfigFile(filepath.Join(cfgPath, "not-a-directory", "agent.yaml"))
	r.h.reconcilePendingMTLSCert()
	if _, confirm, _ := r.renewal.counts(); confirm != 2 {
		t.Fatalf("confirm calls = %d, want 2: the promotion was never attempted", confirm)
	}
	if r.h.config.PendingMTLSCertificate != b.CertPEM {
		t.Fatal("B is not left pending after the failed save; the rig did not exercise the failure")
	}
	if r.src.Current() != a.TLS {
		t.Fatal("a certificate whose promotion failed to save reached the shared holder")
	}
	r.tls.ExpectPresented(t, r.aux, a, "auxiliary after a failed promotion save")

	viper.SetConfigFile(cfgPath)
	r.h.reconcilePendingMTLSCert()
	r.tls.AcceptOnly(b)
	r.tls.ExpectPresented(t, r.aux, b, "auxiliary after the retried promotion")
}
