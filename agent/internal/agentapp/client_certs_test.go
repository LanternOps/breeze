package agentapp

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/mtls/mtlstest"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/workspaceindex"
)

// #14579: the UniFi collector client and the workspace-index client are built
// once at startup. After the heartbeat stores a promoted certificate in the
// shared holder, their next connections must present it, without rebuilding
// them, and connections opened with the retired certificate must not carry
// further requests.

func certConfig(c mtlstest.Cert) *config.Config {
	return &config.Config{
		AgentID:         "agent-1",
		MtlsCertPEM:     c.CertPEM,
		MtlsKeyPEM:      c.KeyPEM,
		MtlsCertExpires: c.TLS.Leaf.NotAfter.UTC().Format(time.RFC3339),
	}
}

func workspaceClientFor(t *testing.T, cfg *config.Config, url string, httpClient *http.Client) func() error {
	t.Helper()
	client := workspaceindex.NewClient(workspaceIndexClientConfig(cfg, func() string { return url },
		secmem.NewSecureString("agent-token"), httpClient, nil))
	return func() error {
		_, err := client.FetchConfig(context.Background())
		return err
	}
}

func TestAuxiliaryClientsPresentPromotedCertificate(t *testing.T) {
	a := mtlstest.NewCert(t, "A")
	b := mtlstest.NewCert(t, "B")
	srv := mtlstest.NewServer(t, true, false)
	cfg := certConfig(a)
	src := startupClientCertSource(cfg, srv.ClientTemplate())
	token := secmem.NewSecureString("agent-token")

	unifi := newUnifiAPIClient(token, src)
	workspace := workspaceClientFor(t, cfg, srv.URL, newUnifiAPIClient(token, src))

	srv.ExpectPresented(t, unifi, a, "UniFi client at startup")
	if err := workspace(); err != nil {
		t.Fatalf("workspace client at startup: %v", err)
	}
	if got, _ := srv.Last(); string(got) != string(a.DER()) {
		t.Fatalf("workspace client at startup presented %s, want A", mtlstest.Describe(got))
	}
	conns := srv.Conns()

	// What the heartbeat does on a confirmed promotion.
	src.Store(b.TLS)
	srv.AcceptOnly(b)

	srv.ExpectPresented(t, unifi, b, "UniFi client after promotion")
	if err := workspace(); err != nil {
		t.Fatalf("workspace client after promotion: %v", err)
	}
	if got, _ := srv.Last(); string(got) != string(b.DER()) {
		t.Fatalf("workspace client after promotion presented %s, want B", mtlstest.Describe(got))
	}
	if got := srv.Conns() - conns; got != 2 {
		t.Fatalf("new connections after promotion = %d, want 2: a keep-alive connection opened with A was reused", got)
	}

	srv.AcceptOnly(a)
	unifi.CloseIdleConnections()
	if err := mtlstest.Get(unifi, srv.URL); err == nil {
		t.Fatal("UniFi client: a server that accepts only the retired certificate still served it")
	}
}

// Startup with an expired certificate leaves the holder empty, so the
// auxiliary clients run bearer-only; once the heartbeat's recovery stores the
// new certificate they present it.
func TestAuxiliaryClientsBuiltBearerOnlyPresentRecoveredCertificate(t *testing.T) {
	expired := mtlstest.NewCertValid(t, "expired", time.Now().Add(-72*time.Hour), time.Now().Add(-48*time.Hour))
	recovered := mtlstest.NewCert(t, "recovered")
	srv := mtlstest.NewServer(t, false, false)
	src := startupClientCertSource(certConfig(expired), srv.ClientTemplate())
	if src.Current() != nil {
		t.Fatal("startup loaded an expired certificate into the holder")
	}

	unifi := newUnifiAPIClient(secmem.NewSecureString("agent-token"), src)
	if err := mtlstest.Get(unifi, srv.URL); err != nil {
		t.Fatalf("bearer-only request: %v", err)
	}
	if got, _ := srv.Last(); got != nil {
		t.Fatalf("bearer-only UniFi client presented %s", mtlstest.Describe(got))
	}

	src.Store(recovered.TLS)
	srv.AcceptOnly(recovered)
	srv.ExpectPresented(t, unifi, recovered, "UniFi client after recovery")
}

func TestStartupClientCertSource(t *testing.T) {
	valid := mtlstest.NewCert(t, "valid")

	if src := startupClientCertSource(certConfig(valid), nil); src.Current() == nil {
		t.Fatal("a valid certificate was not loaded")
	}
	if src := startupClientCertSource(&config.Config{}, nil); src.Current() != nil {
		t.Fatal("a certificate appeared with none configured")
	}
	noKey := certConfig(valid)
	noKey.MtlsKeyPEM = ""
	if src := startupClientCertSource(noKey, nil); src.Current() != nil {
		t.Fatal("a certificate was loaded without its key")
	}
	bad := certConfig(valid)
	bad.MtlsKeyPEM = "not a key"
	if src := startupClientCertSource(bad, nil); src.Current() != nil {
		t.Fatal("an unparseable key pair was loaded")
	}
}
