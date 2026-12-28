package discovery

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// The guard reads source, not a build: it covers every file whatever its build
// tags, so also arp.go, which the CGO_ENABLED=0 test runs never compile.
//
// It is an allow list. A guarded scan runs through guardedSources, and there
// only the files named in allowedOpens may import or use what can open a
// connection or start a program. A package this test does not know counts as one
// that can.

// guardedSources are the packages a guarded scan or check runs through, and the
// handlers. The checks share their files with the unguarded ones.
var guardedSources = []string{"*.go", "../snmppoll/*.go", "../netguard/*.go", "../netbind/*.go", "../gatewayproof/*.go",
	"../netattach/*.go", "../collectors/networkcontext/*.go", "../heartbeat/handlers_network_guarded.go",
	"../heartbeat/handlers_probe_guarded.go", "../heartbeat/handlers_monitor.go", "../heartbeat/handlers_network.go", "../heartbeat/monitor_net*.go"}

// harmlessImports open nothing. Of the packages in this repository: they send
// nothing to the network that is scanned, or are themselves guardedSources.
var harmlessImports = regexp.MustCompile(`^(bufio|bytes|cmp|context|crypto/rand|crypto/sha256|encoding/(binary|hex|json|xml)|errors|fmt|io|io/fs|log/slog|maps|math|math/big|math/rand/v2|net/netip|net/url` +
	`|path/filepath|regexp|runtime|runtime/debug|slices|sort|strconv|strings|sync|sync/atomic|time|unicode|unicode/utf8` +
	`|github\.com/google/uuid|github\.com/gopacket/gopacket|github\.com/gopacket/gopacket/layers|golang\.org/x/net/bpf|golang\.org/x/net/ipv4` +
	`|github\.com/breeze-rmm/agent/internal/(atomicrename|collectors/networkcontext|config|logging|netbind|observability|remote/tools|topologycanon|wire))$`)

// harmlessNames are what a file may use of a package that can also open
// something. Every other name of it must be in allowedOpens.
var harmlessNames = map[string]*regexp.Regexp{
	"net": regexp.MustCompile(`^(Addr|CIDRMask|Conn|DNSError|Err[A-Z]\w*|Error|Flag(Loopback|Running|Up)|HardwareAddr|IP|IPAddr|IPMask|IPNet|IPv4|Interface|InterfaceBy(Index|Name)|Interfaces` +
		`|JoinHostPort|SplitHostPort|PacketConn|Parse(CIDR|IP|MAC)|TCPAddr|UDPAddr)$`),
	"os":                    regexp.MustCompile(`^(CreateTemp|Err[A-Z]\w*|File|Getpid|Lstat|MkdirAll|Open|ReadDir|ReadFile|Readlink|Remove|Rename|SameFile|Stat)$`),
	"syscall":               regexp.MustCompile(`^(RawConn|Errno|E[A-Z]+)$`),
	"golang.org/x/net/icmp": regexp.MustCompile(`^(Echo|Message|ParseMessage)$`),
	"github.com/gosnmp/gosnmp": regexp.MustCompile(`^(AES\w*|Asn1BER|Auth(NoPriv|Priv)|AuthorizationError|Counter(32|64)|DES|EndOfMibView|Err[A-Z]\w*|Gauge32|Integer|MD5|NewLogger|No[A-Z]\w*|Null|OctetString` +
		`|SHA\d*|SNMPError|Snmp(PDU|Packet|V3\w*|Version)|TimeTicks|ToBigInt|Uinteger32|UserSecurityModel|UsmSecurityParameters|Version(1|2c|3)|WalkFunc)$`),
	"net/http":   regexp.MustCompile(`^(ErrUseLastResponse|Header|Method\w+|NewRequestWithContext|Request|Status\w+)$`),
	"crypto/tls": regexp.MustCompile(`^Config$`),
	// Not the scans: a scanner without a binding does not run as a guarded one, but
	// PingSweep and ScanARP take any.
	"github.com/breeze-rmm/agent/internal/discovery": regexp.MustCompile(`^(Adjacency\w+|CollectSNMPBound|DeviceAdjacency|DiscoveredHost|HTTPAdjacencyPoster|LegacyAdjacencyFromSections` +
		`|NewScanner|OpenAdjacencyState|ParseAdjacencyDispatch|PingBound|PingResult|SNMPCredential|ScanConfig|Scanner|Section\w+|TargetPhysical)$`),
	"github.com/breeze-rmm/agent/internal/httputil":     regexp.MustCompile(`^RetryConfig$`),
	"github.com/breeze-rmm/agent/internal/snmppoll":     regexp.MustCompile(`^(OctetStringToText|SNMP(Auth|Client|ClientConfig|Device|Metric|Version)|SnmpStatusError|Cadence(Fast|Slow)|Default(Mode|PollLimits)|ErrCode\w+|Mode(Get|Walk)|OIDSpec|PollLimits|SpecsFromOIDs|Version(1|2c|3)|\w+OID|AssembleFdbV2|Fdb(Column|Status\w+|Tables|V2Row)|NewFdbColumn|Parse(Auth|Priv)Protocol|VLANMappingComplete)$`),
	"github.com/breeze-rmm/agent/internal/netguard":     regexp.MustCompile(`^(Answers|Binding|CredentialDatagramAge|CredentialProofAge|Err[A-Z]\w*|ExpectedGateway|MaxObserved|MismatchError|ProbeProofAge|RepeatedProbeAge)$`),
	"github.com/breeze-rmm/agent/internal/netattach":    regexp.MustCompile(`^Attachment$`),
	"github.com/breeze-rmm/agent/internal/gatewayproof": regexp.MustCompile(`^(Err[A-Z]\w*|Interface)$`),
	"github.com/breeze-rmm/agent/internal/procspawn":    regexp.MustCompile(`^$`),
	"github.com/gopacket/gopacket/pcap":                 regexp.MustCompile(`^(Handle|NextErrorTimeoutExpired)$`),
	"os/exec":                                           regexp.MustCompile(`^Cmd$`),
}

// allowedOpens is what may open something, and where. "import p" allows every
// use of the package p.
var allowedOpens = map[string][]string{
	// The probes of the scan, all behind the openers variable.
	"netops.go": {"net.DialTimeout", "net.LookupAddr", "icmp.ListenPacket", "procspawn.Command", "snmppoll.CollectMetrics", "snmppoll.NewClient"},
	"arp.go":    {"pcap.OpenLive"},
	// TLS on a connection that openers.dialTCP made, and the look at its certificate. The
	// system may fetch something for that one; trustOf leaves it out where a guarded scan
	// would not allow it.
	"webcheck.go": {"import crypto/x509", "tls.Client"},
	// The upload to the Breeze API, through the heartbeat's client and after the
	// last proof. It is no probe of the network.
	"adjacency_transport.go": {"http.Client", "http.DefaultClient", "httputil.Do"},
	"../snmppoll/client.go":  {"gosnmp.GoSNMP"},
	// The session, and the dialers of the binding.
	"../heartbeat/handlers_network_guarded.go": {"netguard.Begin"},
	"../heartbeat/handlers_probe_guarded.go":   {"netguard.Acquire", "netguard.Lease"},
	// The transport dials through the binding, and the resolver is the binding's.
	"../heartbeat/monitor_net_bound.go": {"http.Client", "http.Transport", "net.Resolver"},
	// What the unguarded checks open; see TestGuardedChecksNeverUseTheSystemsNet.
	"../heartbeat/monitor_net.go":   {"discovery.PingSweep", "http.Client", "http.Transport", "net.DialTimeout", "net.Dialer", "net.LookupIP", "net.Resolver", "snmppoll.CollectMetrics"},
	"../netguard/binding.go":        {"net.Dialer", "net.ListenConfig", "net.Resolver", "net.UDPConn"},
	"../netguard/hub.go":            {"netattach.Current"},
	"../netguard/proof.go":          {"gatewayproof.Prove"},
	"../netguard/linger_unix.go":    {"syscall.Linger", "syscall.SOL_SOCKET", "syscall.SO_LINGER", "syscall.SetsockoptLinger"},
	"../netguard/linger_windows.go": {"syscall.Handle", "syscall.Linger", "syscall.SOL_SOCKET", "syscall.SO_LINGER", "syscall.SetsockoptLinger"},
	// The socket options that bind.
	"../netbind/bind_darwin.go":  {"import syscall"},
	"../netbind/bind_linux.go":   {"import syscall"},
	"../netbind/bind_windows.go": {"import golang.org/x/sys/windows"},
	// The proof itself, on the interface it proves.
	"../gatewayproof/prove_darwin.go":  {"import golang.org/x/sys/unix", "import unsafe", "os.NewFile"},
	"../gatewayproof/prove_linux.go":   {"import golang.org/x/sys/unix"},
	"../gatewayproof/prove_windows.go": {"import golang.org/x/sys/windows", "import unsafe"},
	// Reads of the system's own tables. The resolver finds the server's address,
	// for which the guard never asks.
	"../netattach/attachment.go":                     {"net.DefaultResolver"},
	"../netattach/deps_windows.go":                   {"import golang.org/x/sys/windows", "import unsafe"},
	"../collectors/networkcontext/command.go":        {"procspawn.CommandContext"},
	"../collectors/networkcontext/darwin.go":         {"import golang.org/x/net/route", "import syscall"},
	"../collectors/networkcontext/dns_darwin_cgo.go": {"import C", "import unsafe"},
	"../collectors/networkcontext/linux.go":          {"import syscall"},
	"../collectors/networkcontext/lookup_darwin.go":  {"import golang.org/x/net/route", "import syscall"},
	"../collectors/networkcontext/lookup_linux.go":   {"import syscall"},
	"../collectors/networkcontext/state_windows.go":  {"import golang.org/x/sys/windows"},
	"../collectors/networkcontext/watch_darwin.go":   {"import golang.org/x/net/route", "import syscall"},
	"../collectors/networkcontext/watch_linux.go":    {"import syscall"},
	"../collectors/networkcontext/watch_windows.go":  {"import golang.org/x/sys/windows", "import unsafe"},
	"../collectors/networkcontext/windows.go":        {"import golang.org/x/sys/windows", "import unsafe"},
}

type openHit struct {
	File string
	Line int
	Name string
}

func (h openHit) String() string { return fmt.Sprintf("%s:%d uses %s", h.File, h.Line, h.Name) }

// findOpens lists every use in one file of what is not known to be harmless.
func findOpens(t *testing.T, path string, src any) []openHit {
	t.Helper()
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, src, parser.ParseComments)
	if err != nil {
		t.Fatal(err)
	}
	var hits []openHit
	add := func(pos token.Pos, name string) {
		hits = append(hits, openHit{File: path, Line: fset.Position(pos).Line, Name: name})
	}
	byName := map[string]string{} // name in this file -> import path
	for _, imp := range f.Imports {
		p, _ := strconv.Unquote(imp.Path.Value)
		if harmlessImports.MatchString(p) {
			continue
		}
		name := last(p)
		if imp.Name != nil {
			name = imp.Name.Name
		}
		if harmlessNames[p] == nil || name == "." {
			add(imp.Pos(), "import "+p)
			continue
		}
		byName[name] = p
	}
	for _, group := range f.Comments {
		for _, c := range group.List {
			if strings.HasPrefix(c.Text, "//go:linkname") {
				add(c.Pos(), "go:linkname")
			}
		}
	}
	ast.Inspect(f, func(n ast.Node) bool {
		sel, ok := n.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		id, ok := sel.X.(*ast.Ident)
		if !ok {
			return true
		}
		if p := byName[id.Name]; p != "" && !harmlessNames[p].MatchString(sel.Sel.Name) {
			add(sel.Pos(), last(p)+"."+sel.Sel.Name)
		}
		return true
	})
	return hits
}

// unallowed is what findOpens lists and allowedOpens does not name for the file.
func unallowed(t *testing.T, path string, src any) []openHit {
	t.Helper()
	return slices.DeleteFunc(findOpens(t, path, src), func(h openHit) bool {
		allowed := allowedOpens[path]
		pkg, _, _ := strings.Cut(h.Name, ".")
		return slices.Contains(allowed, h.Name) || slices.ContainsFunc(allowed, func(a string) bool {
			return strings.HasPrefix(a, "import ") && !strings.HasPrefix(h.Name, "import ") && last(a) == pkg
		})
	})
}

func last(p string) string { return p[strings.LastIndexAny(p, "/ ")+1:] }

func sourceFiles(t *testing.T, pattern string) []string {
	t.Helper()
	all, err := filepath.Glob(pattern)
	if err != nil {
		t.Fatal(err)
	}
	files := slices.DeleteFunc(all, func(f string) bool { return strings.HasSuffix(f, "_test.go") })
	if len(files) == 0 {
		t.Fatalf("found nothing at %s", pattern)
	}
	for i := range files {
		files[i] = filepath.ToSlash(files[i]) // as allowedOpens spells them, also on Windows
	}
	return files
}

func TestNoSocketOpensOutsideTheSeam(t *testing.T) {
	used := map[string][]string{}
	for _, pattern := range guardedSources {
		for _, path := range sourceFiles(t, pattern) {
			for _, hit := range findOpens(t, path, nil) {
				used[path] = append(used[path], hit.Name)
			}
			for _, hit := range unallowed(t, path, nil) {
				t.Errorf("%s, which allowedOpens does not name for this file", hit)
			}
		}
	}
	for path, names := range allowedOpens {
		for _, name := range names {
			if !slices.ContainsFunc(used[path], func(u string) bool {
				return u == name || strings.HasPrefix(name, "import ") && strings.HasPrefix(u, last(name)+".")
			}) {
				t.Errorf("%s no longer uses %s: take it off the list", path, name)
			}
		}
	}
}

// The guard sees an open under any alias, a type or a value as well as a call,
// and a package it does not know. Each of these is refused in every package.
func TestSeamGuardSeesOpens(t *testing.T) {
	for src, want := range map[string]string{
		`import "net"; func f() { net.Dial("tcp", "x") }`:                                      "net.Dial",
		`import n "net"; func f() { n.LookupHost("x") }`:                                       "net.LookupHost",
		`import n "net"; func f() { n.Dial("tcp", "x") }`:                                      "net.Dial",
		`import "net"; var d = net.Dialer{}`:                                                   "net.Dialer",
		`import "net"; var c net.ListenConfig`:                                                 "net.ListenConfig",
		`import "net"; func f() { net.DefaultResolver.LookupAddr(nil, "x") }`:                  "net.DefaultResolver",
		`import "net"; func f() { net.ResolveUDPAddr("udp", "x") }`:                            "net.ResolveUDPAddr",
		`import "net"; func f() { net.SomethingNew() }`:                                        "net.SomethingNew",
		`import . "net"; func f() { Dial("tcp", "x") }`:                                        "import net",
		`import "crypto/tls"; func f() { tls.Dial("tcp", "x", nil) }`:                          "tls.Dial",
		`import x "crypto/tls"; func f() { x.Dial("tcp", "x", nil) }`:                          "tls.Dial",
		`import "net/smtp"; func f() { smtp.Dial("x") }`:                                       "import net/smtp",
		`import "github.com/breeze-rmm/agent/internal/snmppoll"; var f = snmppoll.NewClient`:   "snmppoll.NewClient",
		`import "net/http"; var c = http.Client{}`:                                             "http.Client",
		`import "github.com/breeze-rmm/agent/internal/discovery"; var f = discovery.PingSweep`: "discovery.PingSweep",
		`import "os/exec"; var f = exec.Command`:                                               "exec.Command",
		`import "os"; var f = os.StartProcess`:                                                 "os.StartProcess",
		`import "syscall"; func f() { syscall.Socket(2, 1, 0) }`:                               "syscall.Socket",
		`import "golang.org/x/sys/unix"; func f() { unix.Socket(2, 1, 0) }`:                    "import golang.org/x/sys/unix",
		`import "golang.org/x/sys/windows"; var f = windows.Socket`:                            "import golang.org/x/sys/windows",
		`import "golang.org/x/net/icmp"; var f = icmp.ListenPacket`:                            "icmp.ListenPacket",
		`import "github.com/gopacket/gopacket/pcap"; var f = pcap.OpenOffline`:                 "pcap.OpenOffline",
		`import "example.com/unknown"; var f = unknown.F`:                                      "import example.com/unknown",
		`import _ "example.com/unknown"`:                                                       "import example.com/unknown",
		`import "C"`:                                                                           "import C",
		"import _ \"unsafe\"\n//go:linkname dial net.dial\nfunc dial()":                        "import unsafe",
	} {
		for _, path := range []string{"probe.go", "../netguard/probe.go", "../netguard/session.go", "../heartbeat/handlers_network_guarded.go",
			"../heartbeat/handlers_probe_guarded.go", "../heartbeat/handlers_monitor.go"} {
			hits := unallowed(t, path, "package p; "+src)
			if len(hits) == 0 || hits[0].Name != want {
				t.Errorf("%s: %s: %v, want %s", path, src, hits, want)
			}
		}
	}
	if hits := unallowed(t, "clean.go", `package p; import "net"; var ip = net.ParseIP("x"); type c net.Conn`); len(hits) != 0 {
		t.Errorf("flagged %v", hits)
	}
}

// systemNet opens what the system chooses. Only the five unguarded handlers may run a
// check with it.
func TestGuardedChecksNeverUseTheSystemsNet(t *testing.T) {
	unguarded := []string{"handleNetworkDnsCheck", "handleNetworkHttpCheck", "handleNetworkPing", "handleNetworkTcpCheck", "handleSnmpPoll"}
	var users []string
	for _, path := range sourceFiles(t, "../heartbeat/*.go") {
		for _, d := range parseFile(t, path).Decls {
			fn, ok := d.(*ast.FuncDecl)
			if !ok {
				continue
			}
			ofSystemNet := false
			if fn.Recv != nil {
				id, isIdent := fn.Recv.List[0].Type.(*ast.Ident)
				ofSystemNet = isIdent && id.Name == "systemNet"
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok && (id.Name == "unguardedNet" || id.Name == "systemNet") {
					users = append(users, fn.Name.Name)
				}
				return true
			})
			// Beside it, monitor_net.go opens nothing.
			if path == "../heartbeat/monitor_net.go" && !ofSystemNet {
				t.Errorf("%s has %s, which is not a method of systemNet", path, fn.Name.Name)
			}
		}
	}
	slices.Sort(users)
	if !slices.Equal(users, unguarded) {
		t.Errorf("the system's net is used in %v, want %v", users, unguarded)
	}
}

// Within netops.go each open is in one of the openers' own functions, and
// nothing but the openers variable refers to those.
func TestSystemOpenersAreReachedOnlyThroughTheVariable(t *testing.T) {
	private := map[string]bool{"systemDialTCP": true, "systemListenICMP": true, "systemNewSNMPClient": true, "systemCollectSNMP": true, "systemLookupAddr": true, "systemNeighbors": true, "scanARPWith": true}
	for _, path := range sourceFiles(t, "*.go") {
		f := parseFile(t, path)
		for _, d := range f.Decls {
			fn, ok := d.(*ast.FuncDecl)
			if !ok || fn.Name.Name == "systemOpeners" || fn.Body == nil {
				continue
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok && private[id.Name] {
					t.Errorf("%s: %s uses %s, not the openers variable", path, fn.Name.Name, id.Name)
				}
				return true
			})
		}
	}
	// Only a test replaces the real functions.
	seams := map[string]bool{"openers": true, "scanARP": true, "pingSweep": true, "scanPorts": true, "discoverSNMP": true, "readARPCache": true,
		"openPhysicalSession": true, "collectPhysicalFor": true, "physicalTargetWorkers": true, "physicalTargetBudget": true, "webRoots": true,
		"webCheckLimit": true, "webFirstLimit": true, "webTotalLimit": true, "webAddedLimit": true, "webScanLimit": true, "webVerifySlots": true, "systemMayFetch": true}
	for _, path := range sourceFiles(t, "*.go") {
		ast.Inspect(parseFile(t, path), func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.AssignStmt:
				for _, l := range n.Lhs {
					root := l
					if sel, ok := l.(*ast.SelectorExpr); ok {
						root = sel.X
					}
					if id, ok := root.(*ast.Ident); ok && seams[id.Name] && n.Tok == token.ASSIGN {
						t.Errorf("%s assigns %s outside a test", path, id.Name)
					}
				}
			case *ast.UnaryExpr:
				if id, ok := n.X.(*ast.Ident); ok && n.Op == token.AND && seams[id.Name] {
					t.Errorf("%s takes the address of %s", path, id.Name)
				}
			}
			return true
		})
	}
}

func parseFile(t *testing.T, path string) *ast.File {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func funcNamed(f *ast.File, name string) *ast.FuncDecl {
	for _, d := range f.Decls {
		if fn, ok := d.(*ast.FuncDecl); ok && fn.Name.Name == name {
			return fn
		}
	}
	return nil
}

func callsIn(fn *ast.FuncDecl, callee string) int {
	n := 0
	if fn != nil {
		ast.Inspect(fn, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			switch c := call.Fun.(type) {
			case *ast.Ident:
				if c.Name == callee {
					n++
				}
			case *ast.SelectorExpr:
				if x, ok := c.X.(*ast.Ident); ok && x.Name+"."+c.Sel.Name == callee {
					n++
				}
			}
			return true
		})
	}
	return n
}

func callersOf(f *ast.File, callee string) []string {
	var out []string
	for _, d := range f.Decls {
		if fn, ok := d.(*ast.FuncDecl); ok && callsIn(fn, callee) > 0 {
			out = append(out, fn.Name.Name)
		}
	}
	return out
}

// CI never compiles arp.go (cgo), but macOS release builds do; there this is
// the only test of its binding.
func lastArgIsBinding(call *ast.CallExpr) bool {
	if len(call.Args) == 0 {
		return false
	}
	id, ok := call.Args[len(call.Args)-1].(*ast.Ident)
	return ok && id.Name == "b"
}

func TestArpSweepFiltersByBinding(t *testing.T) {
	f := parseFile(t, "arp.go")
	if got := callersOf(f, "pcap.OpenLive"); !reflect.DeepEqual(got, []string{"scanARPOnInterface"}) {
		t.Fatal(got)
	}
	if got := callersOf(f, "scanARPOnInterface"); !reflect.DeepEqual(got, []string{"scanARPWith"}) {
		t.Fatal(got)
	}
	sweep := funcNamed(f, "scanARPWith")
	if callsIn(sweep, "arpInterfaceAllowed") != 1 || callsIn(sweep, "arpSourceAllowed") != 1 {
		t.Fatal("the pcap sweep skips the interface filter or the bound source")
	}
	// Each filter is the condition of a skip.
	for _, filter := range []string{"arpInterfaceAllowed", "arpSourceAllowed"} {
		skips := false
		ast.Inspect(sweep, func(n ast.Node) bool {
			stmt, ok := n.(*ast.IfStmt)
			if !ok || len(stmt.Body.List) != 1 {
				return true
			}
			not, ok := stmt.Cond.(*ast.UnaryExpr)
			if !ok || not.Op != token.NOT {
				return true
			}
			call, ok := not.X.(*ast.CallExpr)
			if !ok {
				return true
			}
			branch, ok := stmt.Body.List[0].(*ast.BranchStmt)
			if id, isIdent := call.Fun.(*ast.Ident); ok && isIdent && id.Name == filter && branch.Tok == token.CONTINUE && lastArgIsBinding(call) {
				skips = true
			}
			return true
		})
		if !skips {
			t.Errorf("scanARPWith does not skip what %s refuses for the binding", filter)
		}
	}
	passed := false
	ast.Inspect(sweep, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok && len(call.Args) > 1 {
			if id, ok := call.Fun.(*ast.Ident); ok && id.Name == "scanARPOnInterface" {
				arg, ok := call.Args[1].(*ast.Ident)
				passed = ok && arg.Name == "b"
			}
		}
		return true
	})
	if !passed {
		t.Error("scanARPOnInterface is not given the binding")
	}
	if callsIn(funcNamed(f, "scanARPOnInterface"), "ctx.Err") == 0 {
		t.Error("scanARPOnInterface goes on after a cancel")
	}
}

// The system's whole table names hosts on every interface, so only an unbound
// scan reads it.
func TestBoundNeighborsNeverReadTheWholeTable(t *testing.T) {
	f := parseFile(t, "netops.go")
	if got := callersOf(f, "readARPTable"); !reflect.DeepEqual(got, []string{"systemNeighbors"}) {
		t.Fatal(got)
	}
	fn := funcNamed(f, "systemNeighbors")
	unbound, ok := fn.Body.List[0].(*ast.IfStmt)
	if !ok || callsIn(fn, "readARPTable") != 1 || callsIn(fn, "boundNeighborsFrom") != 1 {
		t.Fatal("systemNeighbors does not choose between the two readers")
	}
	cond, ok := unbound.Cond.(*ast.BinaryExpr)
	if !ok || cond.Op != token.EQL {
		t.Fatal("systemNeighbors does not ask first whether the scan is bound")
	}
	inBranch := 0
	ast.Inspect(unbound.Body, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			if id, ok := call.Fun.(*ast.Ident); ok && id.Name == "readARPTable" {
				inBranch++
			}
		}
		return true
	})
	if inBranch != 1 {
		t.Fatal("the whole table is read outside the unbound branch")
	}
}
