package heartbeat

import (
	"encoding/json"
	"net"
	"net/netip"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/tools"
	"golang.org/x/net/dns/dnsmessage"
)

// fakeDNS is a name server that can lose questions before it sees them.
type fakeDNS struct {
	mu      sync.Mutex
	asked   []dnsmessage.Type // also the lost ones
	lose    func(n int, since time.Duration) bool
	last    time.Time
	fail    dnsmessage.Type
	records map[dnsmessage.Type]dnsmessage.ResourceBody
}

func (f *fakeDNS) questions() []dnsmessage.Type {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.asked)
}

func (f *fakeDNS) answer(b []byte) []byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	var m dnsmessage.Message
	if m.Unpack(b) != nil || len(m.Questions) != 1 {
		return nil
	}
	q := m.Questions[0]
	f.asked = append(f.asked, q.Type)
	since := time.Since(f.last)
	f.last = time.Now()
	if f.lose != nil && f.lose(len(f.asked), since) {
		return nil
	}
	reply := dnsmessage.Message{Header: dnsmessage.Header{ID: m.ID, Response: true, RecursionAvailable: true}, Questions: m.Questions}
	if len(f.records) == 0 {
		reply.RCode = dnsmessage.RCodeNameError
	}
	if f.fail == q.Type {
		reply.RCode = dnsmessage.RCodeServerFailure
	}
	if body := f.records[q.Type]; body != nil {
		reply.Answers = []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: q.Name, Type: q.Type, Class: dnsmessage.ClassINET, TTL: 1}, Body: body}}
	}
	out, _ := reply.Pack()
	return out
}

func startFakeDNS(t *testing.T, f *fakeDNS) string {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		b := make([]byte, 1500)
		for {
			n, from, err := conn.ReadFrom(b)
			if err != nil {
				return
			}
			if out := f.answer(b[:n]); out != nil {
				_, _ = conn.WriteTo(out, from)
			}
		}
	}()
	return conn.LocalAddr().String()
}

func dnsCheck(t *testing.T, server, recordType string, timeout int) map[string]any {
	t.Helper()
	res := handleNetworkDnsCheck(nil, Command{Payload: map[string]any{"hostname": "host.example.", "recordType": recordType, "nameserver": server, "timeout": float64(timeout)}})
	return decodeCheck(t, res)
}

var (
	bodyA    = &dnsmessage.AResource{A: netip.MustParseAddr("192.0.2.7").As4()}
	bodyAAAA = &dnsmessage.AAAAResource{AAAA: netip.MustParseAddr("2001:db8::7").As16()}
	bodyMX   = &dnsmessage.MXResource{Pref: 10, MX: dnsmessage.MustNewName("mail.example.")}
	bodyNS   = &dnsmessage.NSResource{NS: dnsmessage.MustNewName("ns.example.")}
	bodyTXT  = &dnsmessage.TXTResource{TXT: []string{"v=1"}}
)

// loseTheSecondAtOnce is Windows while it looks for the hardware address of the
// server: of two datagrams at the same moment only one goes out.
func loseTheSecondAtOnce(n int, since time.Duration) bool {
	return n > 1 && since < 200*time.Millisecond
}

func TestDnsCheckAsksOnlyForItsOwnRecords(t *testing.T) {
	for _, c := range []struct {
		kind, want string
		asked      dnsmessage.Type
	}{{"A", "192.0.2.7", dnsmessage.TypeA}, {"AAAA", "2001:db8::7", dnsmessage.TypeAAAA}, {"a", "192.0.2.7", dnsmessage.TypeA}} {
		t.Run(c.kind, func(t *testing.T) {
			f := &fakeDNS{lose: loseTheSecondAtOnce, records: map[dnsmessage.Type]dnsmessage.ResourceBody{dnsmessage.TypeA: bodyA, dnsmessage.TypeAAAA: bodyAAAA}}
			got := dnsCheck(t, startFakeDNS(t, f), c.kind, 5)
			if got["status"] != "online" || !slices.Equal(got["records"].([]any), []any{c.want}) {
				t.Fatalf("result = %v", got)
			}
			if ms := got["responseMs"].(float64); ms > 700 {
				t.Fatalf("it took %v ms, so a question was repeated", ms)
			}
			if asked := f.questions(); !slices.Equal(asked, []dnsmessage.Type{c.asked}) {
				t.Fatalf("asked %v", asked)
			}
		})
	}
}

// One lost datagram is not an outage, whatever is asked.
func TestDnsCheckRepeatsALostQuestion(t *testing.T) {
	records := map[dnsmessage.Type]dnsmessage.ResourceBody{dnsmessage.TypeA: bodyA, dnsmessage.TypeAAAA: bodyAAAA, dnsmessage.TypeMX: bodyMX, dnsmessage.TypeNS: bodyNS, dnsmessage.TypeTXT: bodyTXT}
	loseFirst := func(n int, _ time.Duration) bool { return n == 1 }
	for _, c := range []struct {
		kind string
		lose func(int, time.Duration) bool
	}{{"A", loseFirst}, {"MX", loseFirst}, {"NS", loseFirst}, {"TXT", loseFirst}, {"CNAME", loseTheSecondAtOnce}} {
		t.Run(c.kind, func(t *testing.T) {
			t.Parallel()
			got := dnsCheck(t, startFakeDNS(t, &fakeDNS{lose: c.lose, records: records}), c.kind, 5)
			if got["status"] != "online" {
				t.Fatalf("result = %v", got)
			}
			if ms := got["responseMs"].(float64); ms < 900 || ms > 3000 {
				t.Fatalf("it took %v ms", ms)
			}
		})
	}
}

// Also in the shortest time that a check can have.
func TestDnsCheckRepeatsWithinOneSecond(t *testing.T) {
	f := &fakeDNS{lose: func(n int, _ time.Duration) bool { return n == 1 }, records: map[dnsmessage.Type]dnsmessage.ResourceBody{dnsmessage.TypeA: bodyA}}
	if got := dnsCheck(t, startFakeDNS(t, f), "A", 1); got["status"] != "online" {
		t.Fatalf("result = %v", got)
	}
}

// An address that needs no question, as from the hosts file.
func TestDnsCheckOfALiteralAddress(t *testing.T) {
	for _, c := range []struct {
		host, kind string
		want       any
	}{
		{"192.0.2.1", "A", []any{"192.0.2.1"}}, {"192.0.2.1", "AAAA", nil},
		{"2001:db8::1", "AAAA", []any{"2001:db8::1"}}, {"2001:db8::1", "A", nil},
		{"::ffff:192.0.2.1", "AAAA", nil},
	} {
		got := decodeCheck(t, handleNetworkDnsCheck(nil, Command{Payload: map[string]any{"hostname": c.host, "recordType": c.kind}}))
		if got["status"] != "online" || !reflect.DeepEqual(got["records"], c.want) {
			t.Errorf("%s %s = %v", c.host, c.kind, got)
		}
	}
}

// One kind answers and the server fails for the other one.
func TestDnsCheckWhenTheServerFailsForThisKind(t *testing.T) {
	f := &fakeDNS{fail: dnsmessage.TypeAAAA, records: map[dnsmessage.Type]dnsmessage.ResourceBody{dnsmessage.TypeA: bodyA}}
	if got := dnsCheck(t, startFakeDNS(t, f), "AAAA", 5); got["status"] != "online" || got["records"] != nil {
		t.Fatalf("result = %v", got)
	}
}

// As before: a name without records of this kind is not an outage.
func TestDnsCheckOfANameWithOnlyTheOtherKind(t *testing.T) {
	f := &fakeDNS{records: map[dnsmessage.Type]dnsmessage.ResourceBody{dnsmessage.TypeAAAA: bodyAAAA}}
	if got := dnsCheck(t, startFakeDNS(t, f), "A", 5); got["status"] != "online" || got["records"] != nil {
		t.Fatalf("result = %v", got)
	}
}

func TestDnsCheckStillSaysOffline(t *testing.T) {
	t.Run("no such name", func(t *testing.T) {
		if got := dnsCheck(t, startFakeDNS(t, &fakeDNS{}), "A", 5); got["status"] != "offline" || got["responseMs"].(float64) > 700 {
			t.Fatalf("result = %v", got)
		}
	})
	t.Run("silent server", func(t *testing.T) {
		f := &fakeDNS{lose: func(int, time.Duration) bool { return true }}
		start := time.Now()
		got := dnsCheck(t, startFakeDNS(t, f), "A", 3)
		if took := time.Since(start); got["status"] != "offline" || took < 2500*time.Millisecond || took > 3500*time.Millisecond {
			t.Fatalf("result = %v after %v", got, took)
		}
		// One at the start and one a second, the last perhaps just as the check ends.
		if n := len(f.questions()); n < 2 || n > 4 {
			t.Fatalf("%d questions", n)
		}
	})
}

func decodeCheck(t *testing.T, res tools.CommandResult) map[string]any {
	t.Helper()
	var got map[string]any
	if err := json.Unmarshal([]byte(res.Stdout), &got); err != nil {
		t.Fatalf("result %+v: %v", res, err)
	}
	return got
}
