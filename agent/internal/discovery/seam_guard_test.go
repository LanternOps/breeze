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

// openers of a socket, a lookup, a process or a client, by import path. A file
// may name them under any import alias.
var openPatterns = map[string]*regexp.Regexp{
	"net":                               regexp.MustCompile(`^(Dial.*|Listen.*|Lookup.*|Resolve.*|Resolver|DefaultResolver|File.*)$`),
	"golang.org/x/net/icmp":             regexp.MustCompile(`^Listen`),
	"golang.org/x/net/proxy":            regexp.MustCompile(`.`),
	"github.com/gopacket/gopacket/pcap": regexp.MustCompile(`^(Open|New|FindAllDevs)`),
	"os/exec":                           regexp.MustCompile(`^(Command.*|LookPath)$`),
	"os":                                regexp.MustCompile(`^StartProcess$`),
	"syscall":                           regexp.MustCompile(`^(Socket.*|Connect.*|Send.*|Bind|StartProcess|ForkExec|Exec)$`),
	"golang.org/x/sys/unix":             regexp.MustCompile(`.`),
	"golang.org/x/sys/windows":          regexp.MustCompile(`.`),
	"net/http":                          regexp.MustCompile(`^(Default.*|Get|Head|Post|PostForm|Client|Transport)$`),
	"github.com/gosnmp/gosnmp":          regexp.MustCompile(`^(GoSNMP|Default|NewGoSNMP.*|NewTrapListener|TrapListener)$`),
	"github.com/breeze-rmm/agent/internal/procspawn":    regexp.MustCompile(`.`),
	"github.com/breeze-rmm/agent/internal/httputil":     regexp.MustCompile(`^Do`),
	"github.com/breeze-rmm/agent/internal/snmppoll":     regexp.MustCompile(`^(NewClient|CollectMetrics.*)$`),
	"github.com/breeze-rmm/agent/internal/netguard":     regexp.MustCompile(`^Begin$`),
	"github.com/breeze-rmm/agent/internal/netattach":    regexp.MustCompile(`.`),
	"github.com/breeze-rmm/agent/internal/gatewayproof": regexp.MustCompile(`.`),
}

type openHit struct {
	File string
	Line int
	Name string
}

func (h openHit) String() string { return fmt.Sprintf("%s:%d uses %s", h.File, h.Line, h.Name) }

// findOpens lists every use of an open in one file.
func findOpens(t *testing.T, path string, src any) []openHit {
	t.Helper()
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, src, 0)
	if err != nil {
		t.Fatal(err)
	}
	var hits []openHit
	add := func(pos token.Pos, name string) {
		hits = append(hits, openHit{File: filepath.Base(path), Line: fset.Position(pos).Line, Name: name})
	}
	byName := map[string]string{} // name in this file -> import path
	for _, imp := range f.Imports {
		p, _ := strconv.Unquote(imp.Path.Value)
		name := p[strings.LastIndex(p, "/")+1:]
		if imp.Name != nil {
			name = imp.Name.Name
		}
		if _, guarded := openPatterns[p]; name == "." && guarded || p == "C" || p == "plugin" {
			add(imp.Pos(), "import "+p)
		}
		byName[name] = p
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
		p := byName[id.Name]
		if pattern := openPatterns[p]; pattern != nil && pattern.MatchString(sel.Sel.Name) {
			add(sel.Pos(), p[strings.LastIndex(p, "/")+1:]+"."+sel.Sel.Name)
		}
		return true
	})
	return hits
}

func sourceFiles(t *testing.T, dir string) []string {
	t.Helper()
	all, err := filepath.Glob(filepath.Join(dir, "*.go"))
	if err != nil {
		t.Fatal(err)
	}
	files := slices.DeleteFunc(all, func(f string) bool { return strings.HasSuffix(f, "_test.go") })
	if len(files) < 5 {
		t.Fatalf("found only %v in %s", files, dir)
	}
	return files
}

// allowedOpens is what may open a socket, and where. Everything else of the
// scan goes through the openers variable.
var allowedOpens = map[string][]string{
	"./netops.go": {"net.DialTimeout", "net.LookupAddr", "icmp.ListenPacket", "procspawn.Command", "snmppoll.NewClient"},
	"./arp.go":    {"pcap.OpenLive"},
	// The upload to the Breeze API, through the heartbeat's client and after the
	// last proof. It is no probe of the network.
	"./adjacency_transport.go": {"http.Client", "http.DefaultClient", "httputil.Do"},
	"../snmppoll/client.go":    {"gosnmp.GoSNMP"},
}

func TestNoSocketOpensOutsideTheSeam(t *testing.T) {
	for _, dir := range []string{".", "../snmppoll"} {
		for _, path := range sourceFiles(t, dir) {
			key := dir + "/" + filepath.Base(path)
			for _, hit := range findOpens(t, path, nil) {
				if !slices.Contains(allowedOpens[key], hit.Name) {
					t.Errorf("%s outside the seam (netops.go)", hit)
				}
			}
		}
	}
}

// The guard sees an open under any alias, and a type as well as a call.
func TestSeamGuardSeesOpens(t *testing.T) {
	for src, want := range map[string]string{
		`import "net"; func f() { net.Dial("tcp", "x") }`:                                    "net.Dial",
		`import n "net"; func f() { n.LookupHost("x") }`:                                     "net.LookupHost",
		`import "net"; var d = net.Dialer{}`:                                                 "net.Dialer",
		`import "net"; func f() { net.DefaultResolver.LookupAddr(nil, "x") }`:                "net.DefaultResolver",
		`import "net"; func f() { net.ResolveUDPAddr("udp", "x") }`:                          "net.ResolveUDPAddr",
		`import . "net"; func f() { Dial("tcp", "x") }`:                                      "import net",
		`import "github.com/breeze-rmm/agent/internal/snmppoll"; var f = snmppoll.NewClient`: "snmppoll.NewClient",
		`import "net/http"; var c = http.Client{}`:                                           "http.Client",
		`import "os/exec"; var f = exec.Command`:                                             "exec.Command",
	} {
		hits := findOpens(t, "probe.go", "package p; "+src)
		if len(hits) == 0 || hits[0].Name != want {
			t.Errorf("%s: %v, want %s", src, hits, want)
		}
	}
	if hits := findOpens(t, "clean.go", `package p; import "net"; var ip = net.ParseIP("x"); type c net.Conn`); len(hits) != 0 {
		t.Errorf("flagged %v", hits)
	}
}

// Within netops.go each open is in one of the openers' own functions, and
// nothing but the openers variable refers to those.
func TestSystemOpenersAreReachedOnlyThroughTheVariable(t *testing.T) {
	private := map[string]bool{"systemDialTCP": true, "systemListenICMP": true, "systemNewSNMPClient": true, "systemLookupAddr": true, "systemNeighbors": true, "scanARPWith": true}
	for _, path := range sourceFiles(t, ".") {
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
		"openPhysicalSession": true, "collectPhysicalFor": true, "physicalTargetWorkers": true, "physicalTargetBudget": true}
	for _, path := range sourceFiles(t, ".") {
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
	for _, name := range []string{"scanARPOnInterface", "sendARPRequests"} {
		if callsIn(funcNamed(f, name), "ctx.Err") == 0 {
			t.Errorf("%s goes on after a cancel", name)
		}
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
