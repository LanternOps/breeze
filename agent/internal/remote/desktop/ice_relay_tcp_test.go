package desktop

// Relay-over-TCP proof for #11838: a device whose network blocks outbound UDP
// must still connect, through the TURN relay over TCP or TLS.
//
// These tests stand up an in-process pion TURN server that listens ONLY on TCP
// (or TLS), hand the agent the ICE server list in the exact shape the API
// issues (UDP, TCP and TLS URLs on one server entry, REST credentials), build
// the agent's peer connection through its production path
// (buildICEConfiguration + newDesktopSettingEngine), and require a real
// connection: ICE connected, the agent's selected local candidate a relay
// reached over tcp/tls, and a data-channel round trip through it.
//
// The UDP URL points at a port with no UDP listener, which is what a UDP
// block looks like to the agent. The agent is relay-only so a loopback host
// path cannot satisfy the test by accident; the viewer side keeps ordinary
// host candidates, like a technician on an open network.

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // TURN REST credentials are HMAC-SHA1 by spec, as the API mints them
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/turn/v5"
	"github.com/pion/webrtc/v4"
)

const relayTestSecret = "relay-test-shared-secret"

// apiStyleTURNCredentials mints a credential the way the API's
// generateTurnCredentials does (apps/api/src/routes/remote/helpers.ts):
// username "<expiry>:breeze:<scope>", credential base64(HMAC-SHA1(secret, username)).
func apiStyleTURNCredentials(secret string) (string, string) {
	username := fmt.Sprintf("%d:breeze:relaytest", time.Now().Add(10*time.Minute).Unix())
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write([]byte(username))
	return username, base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

// startStreamTURNServer starts a TURN server whose only listener is the given
// stream listener (plain TCP or TLS). Allocations relay on 127.0.0.1.
func startStreamTURNServer(t *testing.T, ln net.Listener) {
	t.Helper()
	srv, err := turn.NewServer(turn.ServerConfig{
		Realm:       "breeze.local",
		AuthHandler: turn.LongTermTURNRESTAuthHandler(relayTestSecret, nil),
		ListenerConfigs: []turn.ListenerConfig{{
			Listener: ln,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{
				RelayAddress: net.ParseIP("127.0.0.1"),
				Address:      "127.0.0.1",
			},
		}},
	})
	if err != nil {
		t.Fatalf("start TURN server: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
}

// unusedPort returns a port number with nothing listening on it for the given
// network ("udp4" or "tcp4"), standing in for a transport the firewall drops.
func unusedPort(t *testing.T, network string) int {
	t.Helper()
	switch network {
	case "udp4":
		c, err := net.ListenPacket(network, "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := c.LocalAddr().(*net.UDPAddr).Port
		_ = c.Close()
		return port
	default:
		l, err := net.Listen(network, "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := l.Addr().(*net.TCPAddr).Port
		_ = l.Close()
		return port
	}
}

// newAgentPeer builds the agent side through the production ICE path, as
// StartSession does, with relay-only policy.
func newAgentPeer(t *testing.T, servers []ICEServerConfig) *webrtc.PeerConnection {
	t.Helper()
	config, err := buildICEConfiguration(servers, true)
	if err != nil {
		t.Fatalf("buildICEConfiguration: %v", err)
	}
	api := webrtc.NewAPI(webrtc.WithSettingEngine(newDesktopSettingEngine()))
	pc, err := api.NewPeerConnection(config)
	if err != nil {
		t.Fatalf("agent peer: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	return pc
}

// newViewerPeer is a peer on an unrestricted network: plain host candidates on
// loopback, no ICE servers.
func newViewerPeer(t *testing.T) *webrtc.PeerConnection {
	t.Helper()
	se := webrtc.SettingEngine{}
	se.SetIncludeLoopbackCandidate(true)
	se.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() && ip.To4() != nil })
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("viewer peer: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	return pc
}

// connectThroughRelay runs offer/answer with full gathering, waits for both
// ends to connect, round-trips a data-channel message, and returns the
// relay protocol of the agent's selected local candidate.
func connectThroughRelay(t *testing.T, agent, viewer *webrtc.PeerConnection) string {
	t.Helper()

	echoed := make(chan string, 1)
	agent.OnDataChannel(func(dc *webrtc.DataChannel) {
		dc.OnMessage(func(msg webrtc.DataChannelMessage) { _ = dc.SendText("echo:" + string(msg.Data)) })
	})
	dc, err := viewer.CreateDataChannel("control", nil)
	if err != nil {
		t.Fatal(err)
	}
	dc.OnOpen(func() { _ = dc.SendText("ping") })
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		select {
		case echoed <- string(msg.Data):
		default:
		}
	})

	agentConnected := make(chan struct{})
	agent.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		if s == webrtc.PeerConnectionStateConnected {
			select {
			case <-agentConnected:
			default:
				close(agentConnected)
			}
		}
	})

	offer, err := viewer.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	viewerGathered := webrtc.GatheringCompletePromise(viewer)
	if err := viewer.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-viewerGathered:
	case <-time.After(30 * time.Second):
		t.Fatal("viewer ICE gathering did not complete")
	}
	if err := agent.SetRemoteDescription(*viewer.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	answer, err := agent.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	agentGathered := webrtc.GatheringCompletePromise(agent)
	if err := agent.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-agentGathered:
	case <-time.After(45 * time.Second):
		t.Fatal("agent ICE gathering did not complete")
	}
	sdp := agent.LocalDescription().SDP
	if !strings.Contains(sdp, "typ relay") {
		t.Fatalf("agent answer carries no relay candidate; SDP:\n%s", sdp)
	}
	if err := viewer.SetRemoteDescription(*agent.LocalDescription()); err != nil {
		t.Fatal(err)
	}

	select {
	case <-agentConnected:
	case <-time.After(45 * time.Second):
		t.Fatalf("agent never reached connected (ICE %s)", agent.ICEConnectionState())
	}
	select {
	case got := <-echoed:
		if got != "echo:ping" {
			t.Fatalf("data channel round trip returned %q", got)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("no data-channel round trip through the relay")
	}

	return selectedLocalRelayProtocol(t, agent)
}

// selectedLocalRelayProtocol returns the relay protocol of the local candidate
// in the agent's nominated, succeeded pair, failing if it is not a relay.
func selectedLocalRelayProtocol(t *testing.T, pc *webrtc.PeerConnection) string {
	t.Helper()
	report := pc.GetStats()
	for _, s := range report {
		pair, ok := s.(webrtc.ICECandidatePairStats)
		if !ok || !pair.Nominated || pair.State != webrtc.StatsICECandidatePairStateSucceeded {
			continue
		}
		local, ok := report[pair.LocalCandidateID].(webrtc.ICECandidateStats)
		if !ok {
			t.Fatalf("selected pair's local candidate %q missing from stats", pair.LocalCandidateID)
		}
		if local.CandidateType != webrtc.ICECandidateTypeRelay {
			t.Fatalf("selected local candidate is %s, want relay", local.CandidateType)
		}
		return local.RelayProtocol
	}
	t.Fatal("no nominated, succeeded candidate pair in agent stats")
	return ""
}

func TestDesktopICERelayOverTCPConnectsWhenUDPBlocked(t *testing.T) {
	tcpLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	startStreamTURNServer(t, tcpLn)
	tcpPort := tcpLn.Addr().(*net.TCPAddr).Port
	username, credential := apiStyleTURNCredentials(relayTestSecret)

	// The API's list: UDP and TCP on one server entry. UDP has no listener.
	servers := []ICEServerConfig{{
		URLs: []interface{}{
			fmt.Sprintf("turn:127.0.0.1:%d?transport=udp", unusedPort(t, "udp4")),
			fmt.Sprintf("turn:127.0.0.1:%d?transport=tcp", tcpPort),
		},
		Username:   username,
		Credential: credential,
	}}

	proto := connectThroughRelay(t, newAgentPeer(t, servers), newViewerPeer(t))
	if proto != "tcp" {
		t.Fatalf("agent relay protocol = %q, want tcp", proto)
	}
}

// TestDesktopICEUDPOnlyRelayGathersNothingWhenUDPBlocked is the control for
// the test above: without a TCP or TLS URL, the same UDP block leaves the
// agent with no relay candidate at all, which is what the affected site saw.
// It shows the positive test passes because of the TCP path, not by accident.
func TestDesktopICEUDPOnlyRelayGathersNothingWhenUDPBlocked(t *testing.T) {
	username, credential := apiStyleTURNCredentials(relayTestSecret)
	servers := []ICEServerConfig{{
		URLs:       []interface{}{fmt.Sprintf("turn:127.0.0.1:%d?transport=udp", unusedPort(t, "udp4"))},
		Username:   username,
		Credential: credential,
	}}
	requireNoRelayCandidate(t, newAgentPeer(t, servers))
}

// requireNoRelayCandidate runs full gathering on the agent peer and fails if
// any relay candidate was produced.
func requireNoRelayCandidate(t *testing.T, agent *webrtc.PeerConnection) {
	t.Helper()
	if _, err := agent.CreateDataChannel("control", nil); err != nil {
		t.Fatal(err)
	}
	offer, err := agent.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(agent)
	if err := agent.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-time.After(60 * time.Second):
		t.Fatal("gathering did not complete")
	}
	if sdp := agent.LocalDescription().SDP; strings.Contains(sdp, "typ relay") {
		t.Fatalf("expected no relay candidate; SDP:\n%s", sdp)
	}
}

// --- TURN over TLS -------------------------------------------------------
//
// pion verifies the relay certificate against the system roots with the URL
// host as server name, and offers no hook to add a root. The parent test mints
// a CA, then re-runs this test binary with SSL_CERT_DIR pointing at it, so the
// production verification path runs unmodified. Go reads SSL_CERT_DIR on
// Linux (the CI agent runner) but not on macOS or Windows, where the platform
// verifier is used, so the TLS proof runs on Linux only.

const (
	turnsChildEnv     = "BREEZE_TEST_TURNS_CHILD_DIR"
	turnsChildModeEnv = "BREEZE_TEST_TURNS_CHILD_MODE" // "trusted" or "untrusted"
)

func TestDesktopICERelayOverTURNSConnectsWhenOnlyTLSReachable(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("TLS relay proof needs SSL_CERT_DIR, which Go honours only on Linux")
	}
	if os.Getenv(turnsChildEnv) != "" {
		t.Skip("running as the TLS child")
	}
	dir := t.TempDir()
	caDir := filepath.Join(dir, "ca")
	if err := os.MkdirAll(caDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestCAAndLeaf(t, filepath.Join(caDir, "ca.pem"), filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"))

	emptyDir := filepath.Join(dir, "no-ca")
	if err := os.MkdirAll(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}

	runChild := func(mode, certDir string) {
		t.Helper()
		cmd := exec.Command(os.Args[0], "-test.run", "^TestDesktopICERelayOverTURNSChild$", "-test.v", "-test.timeout", "3m")
		cmd.Env = append(os.Environ(),
			"SSL_CERT_DIR="+certDir, "SSL_CERT_FILE=/nonexistent",
			turnsChildEnv+"="+dir, turnsChildModeEnv+"="+mode)
		out, err := cmd.CombinedOutput()
		if err != nil || !strings.Contains(string(out), "--- PASS: TestDesktopICERelayOverTURNSChild") {
			t.Fatalf("TLS relay child (%s) failed (err=%v):\n%s", mode, err, out)
		}
	}
	// With the CA trusted, the agent connects through the TLS relay.
	runChild("trusted", caDir)
	// Control: the same relay with the CA NOT trusted gathers no relay
	// candidate, so the pass above depends on real certificate verification.
	runChild("untrusted", emptyDir)
}

func TestDesktopICERelayOverTURNSChild(t *testing.T) {
	dir := os.Getenv(turnsChildEnv)
	if dir == "" {
		t.Skip("only runs as the child of TestDesktopICERelayOverTURNSConnectsWhenOnlyTLSReachable")
	}
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem"))
	if err != nil {
		t.Fatal(err)
	}
	rawLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	tlsLn := tls.NewListener(rawLn, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
	startStreamTURNServer(t, tlsLn)
	tlsPort := rawLn.Addr().(*net.TCPAddr).Port
	username, credential := apiStyleTURNCredentials(relayTestSecret)

	// The API's full list when TURN_TLS_HOST is set, on a network that allows
	// only the TLS port: UDP and plain TCP go nowhere.
	servers := []ICEServerConfig{{
		URLs: []interface{}{
			fmt.Sprintf("turn:127.0.0.1:%d?transport=udp", unusedPort(t, "udp4")),
			fmt.Sprintf("turn:127.0.0.1:%d?transport=tcp", unusedPort(t, "tcp4")),
			fmt.Sprintf("turns:localhost:%d?transport=tcp", tlsPort),
		},
		Username:   username,
		Credential: credential,
	}}

	if os.Getenv(turnsChildModeEnv) == "untrusted" {
		requireNoRelayCandidate(t, newAgentPeer(t, servers))
		return
	}
	proto := connectThroughRelay(t, newAgentPeer(t, servers), newViewerPeer(t))
	if proto != "tls" {
		t.Fatalf("agent relay protocol = %q, want tls", proto)
	}
}

// writeTestCAAndLeaf writes a throwaway CA and a leaf for "localhost" signed by it.
func writeTestCAAndLeaf(t *testing.T, caPath, certPath, keyPath string) {
	t.Helper()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "breeze relay test CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatal(err)
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "localhost"},
		DNSNames:     []string{"localhost"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		t.Fatal(err)
	}
	writePEM(t, caPath, "CERTIFICATE", caDER)
	writePEM(t, certPath, "CERTIFICATE", leafDER)
	writePEM(t, keyPath, "EC PRIVATE KEY", keyDER)
}

func writePEM(t *testing.T, path, typ string, der []byte) {
	t.Helper()
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: typ, Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
}
