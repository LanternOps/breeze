package rtcguard

import (
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/pion/webrtc/v4"
)

type seenPanic struct {
	where     string
	recovered any
	stack     string
}

func installHandler(t *testing.T) *[]seenPanic {
	t.Helper()
	seen := &[]seenPanic{}
	SetPanicHandler(func(where string, recovered any, stack []byte) {
		*seen = append(*seen, seenPanic{where, recovered, string(stack)})
	})
	t.Cleanup(func() { SetPanicHandler(nil) })
	return seen
}

// panicOf runs fn and returns the panic that left it, or nil.
func panicOf(fn func()) (r any) {
	defer func() { r = recover() }()
	fn()
	return nil
}

var errBoom = errors.New("boom")

func explode(error) { panic(errBoom) }

// The agent's own process installs no handler: a panic must leave the callback
// exactly as it would without the wrapper.
func TestPanicLeavesTheCallbackByDefault(t *testing.T) {
	if got := panicOf(Func("open", func() { explode(nil) })); got != errBoom {
		t.Errorf("Func: panic value = %v, want the original one", got)
	}
	if got := panicOf(func() { Func1("message", explode)(nil) }); got != errBoom {
		t.Errorf("Func1: panic value = %v, want the original one", got)
	}
}

func TestHandlerIsToldAboutThePanic(t *testing.T) {
	seen := installHandler(t)
	// The handler of this test returns; a real one ends the process. A
	// handler that returns must not turn the panic into a normal return.
	if got := panicOf(Func("open", func() { explode(nil) })); got != errBoom {
		t.Errorf("Func: a returning handler swallowed the panic (got %v)", got)
	}
	if got := panicOf(func() { Func1("message", explode)(nil) }); got != errBoom {
		t.Errorf("Func1: a returning handler swallowed the panic (got %v)", got)
	}
	if len(*seen) != 2 {
		t.Fatalf("handler calls = %d, want 2", len(*seen))
	}
	for i, where := range []string{"open", "message"} {
		got := (*seen)[i]
		if got.where != where || got.recovered != errBoom {
			t.Errorf("call %d = %q, %v; want %q, %v", i, got.where, got.recovered, where, errBoom)
		}
		// The relay to the agent keeps only the start of a long field, so
		// the frame that panicked must come first.
		lines := strings.Split(got.stack, "\n")
		if len(lines) < 2 || !strings.HasPrefix(lines[0], "goroutine ") || !strings.Contains(lines[1], "explode") {
			t.Errorf("call %d: stack does not start at the panicking function:\n%s", i, got.stack)
		}
	}
}

func TestFunc2IsGuarded(t *testing.T) {
	bad := Func2("stopped", func(error, string) { panic(errBoom) })
	if got := panicOf(func() { bad(nil, "") }); got != errBoom {
		t.Errorf("without a handler: panic value = %v, want the original one", got)
	}
	seen := installHandler(t)
	_ = panicOf(func() { bad(nil, "") })
	if len(*seen) != 1 || (*seen)[0].where != "stopped" || (*seen)[0].recovered != errBoom {
		t.Errorf("handler calls = %+v, want one for \"stopped\"", *seen)
	}
	got := ""
	Func2("stopped", func(a, b string) { got = a + b })("a", "b")
	if got != "ab" {
		t.Errorf("arguments arrived as %q", got)
	}
}

func TestRuntimeErrorStackNamesTheCallback(t *testing.T) {
	seen := installHandler(t)
	var m map[string]int
	_ = panicOf(Func("open", func() { m["x"] = 1 }))
	if len(*seen) != 1 || !strings.Contains((*seen)[0].stack, "TestRuntimeErrorStackNamesTheCallback") {
		t.Fatalf("handler calls = %+v, want one whose stack names the callback", *seen)
	}
}

func TestNormalCallbackIsUntouched(t *testing.T) {
	seen := installHandler(t)
	got := 0
	Func("open", func() { got++ })()
	Func1("message", func(n int) { got += n })(41)
	if got != 42 || len(*seen) != 0 {
		t.Fatalf("result = %d, handler calls = %d; want 42 and 0", got, len(*seen))
	}
}

// pionCallbackSetters is every method of the pion objects we use that takes
// one function: the places where our code ends up on a pion goroutine.
func pionCallbackSetters() map[string]bool {
	names := map[string]bool{}
	for _, typ := range []reflect.Type{
		reflect.TypeFor[*webrtc.PeerConnection](),
		reflect.TypeFor[*webrtc.DataChannel](),
		reflect.TypeFor[*webrtc.SCTPTransport](),
		reflect.TypeFor[*webrtc.DTLSTransport](),
		reflect.TypeFor[*webrtc.ICETransport](),
		reflect.TypeFor[*webrtc.ICEGatherer](),
	} {
		for m := range typ.Methods() {
			if strings.HasPrefix(m.Name, "On") && m.Type.NumIn() == 2 && m.Type.In(1).Kind() == reflect.Func {
				names[m.Name] = true
			}
		}
	}
	return names
}

func importsAny(f *ast.File, prefix string) bool {
	for _, imp := range f.Imports {
		if p, _ := strconv.Unquote(imp.Path.Value); strings.HasPrefix(p, prefix) {
			return true
		}
	}
	return false
}

func TestEveryPionCallbackIsGuarded(t *testing.T) {
	setters := pionCallbackSetters()
	for _, want := range []string{"OnMessage", "OnOpen", "OnClose", "OnDataChannel", "OnConnectionStateChange", "OnICEConnectionStateChange", "OnICECandidate"} {
		if !setters[want] {
			t.Fatalf("%s is not among the callback setters found on pion's types: %v", want, setters)
		}
	}
	found := 0
	fset := token.NewFileSet()
	agentRoot := filepath.Join("..", "..", "..")
	err := filepath.WalkDir(agentRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		f, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		if !importsAny(f, "github.com/pion/") {
			return nil
		}
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok || len(call.Args) != 1 {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || !setters[sel.Sel.Name] {
				return true
			}
			found++
			if wrapper, ok := call.Args[0].(*ast.CallExpr); ok {
				if w, ok := wrapper.Fun.(*ast.SelectorExpr); ok {
					if pkg, ok := w.X.(*ast.Ident); ok && pkg.Name == "rtcguard" {
						return true
					}
				}
			}
			t.Errorf("%s: the callback given to %s is not wrapped with rtcguard", fset.Position(call.Pos()), sel.Sel.Name)
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if found < 11 {
		t.Fatalf("found %d callback registrations, want at least the 11 of the desktop session and the clipboard channel", found)
	}
}
