package rtcguard

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

// allowedGoroutines are the goroutines of a desktop session that do without
// the wrapper, by file and enclosing function. Add one only when it recovers
// on its own and the helper can go on without it. The scan checks the recover:
// in the body of each of the goroutines or, with via set, in the function of
// that name they do their work through.
var allowedGoroutines = map[string]struct {
	count  int
	via    string
	reason string
}{
	"desktop/session_stream.go startStreaming":   {4, "", "the capture, metrics, adaptive and cursor loops recover with observability.Recoverer and leave the helper running"},
	"desktop/locked_thread.go startLockedThread": {1, "runLockedThreadWork", "every work item recovers and hands its panic to the caller as an error"},
}

// scannedPaths is where the goroutines of a session in a helper are started,
// and the log shipper a crashing helper flushes. A directory includes those
// below it.
var scannedPaths = []string{
	"desktop",
	"clipboard",
	"../userhelper/banner_windows.go",
	"../logging/shipper.go",
}

// unguardedGoroutines returns what every goroutine f starts without rtcguard
// runs, by enclosing function: that of a go statement, or the function given
// to time.AfterFunc, context.AfterFunc or a WaitGroup's Go.
func unguardedGoroutines(f *ast.File) map[string][]ast.Expr {
	found := map[string][]ast.Expr{}
	for _, decl := range f.Decls {
		where := "(package level)"
		if fn, ok := decl.(*ast.FuncDecl); ok {
			where = fn.Name.Name
		}
		note := func(runs ast.Expr) {
			found[where] = append(found[where], runs)
		}
		ast.Inspect(decl, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.GoStmt:
				if !isGuarded(n.Call.Fun) {
					note(n.Call.Fun)
				}
			case *ast.CallExpr:
				sel, ok := n.Fun.(*ast.SelectorExpr)
				if !ok || len(n.Args) == 0 {
					return true
				}
				last := n.Args[len(n.Args)-1]
				if (sel.Sel.Name == "AfterFunc" || sel.Sel.Name == "Go") && !isGuarded(last) {
					note(last)
				}
			}
			return true
		})
	}
	return found
}

// isGuarded reports whether e is a call of rtcguard.Func or one of its
// variants, which returns the guarded function.
func isGuarded(e ast.Expr) bool {
	call, ok := e.(*ast.CallExpr)
	if !ok {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || !strings.HasPrefix(sel.Sel.Name, "Func") {
		return false
	}
	pkg, ok := sel.X.(*ast.Ident)
	return ok && pkg.Name == "rtcguard"
}

// bodyOf returns the body of the function literal e, or of the function or
// method of f that e names.
func bodyOf(f *ast.File, e ast.Expr) *ast.BlockStmt {
	name := ""
	switch e := e.(type) {
	case *ast.FuncLit:
		return e.Body
	case *ast.Ident:
		name = e.Name
	case *ast.SelectorExpr:
		name = e.Sel.Name
	}
	for _, decl := range f.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Name.Name == name {
			return fn.Body
		}
	}
	return nil
}

func isCallOf(n ast.Node, name string) bool {
	call, ok := n.(*ast.CallExpr)
	if !ok {
		return false
	}
	id, ok := call.Fun.(*ast.Ident)
	return ok && id.Name == name
}

// recovers reports whether no panic leaves body: it defers
// observability.Recoverer or a function that calls recover and does not panic
// again.
func recovers(body *ast.BlockStmt) bool {
	if body == nil {
		return false
	}
	for _, stmt := range body.List {
		d, ok := stmt.(*ast.DeferStmt)
		if !ok {
			continue
		}
		switch fn := d.Call.Fun.(type) {
		case *ast.SelectorExpr:
			if pkg, ok := fn.X.(*ast.Ident); ok && pkg.Name == "observability" && fn.Sel.Name == "Recoverer" {
				return true
			}
		case *ast.FuncLit:
			if callsRecover(fn.Body) && !panicsAgain(fn.Body) {
				return true
			}
		}
	}
	return false
}

// callsRecover looks for a recover of body's own: in a nested function it has
// no effect.
func callsRecover(body *ast.BlockStmt) bool {
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if _, nested := n.(*ast.FuncLit); nested {
			return false
		}
		found = found || isCallOf(n, "recover")
		return true
	})
	return found
}

// panicsAgain looks for a panic in body that no nested function recovers.
func panicsAgain(body *ast.BlockStmt) bool {
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if lit, nested := n.(*ast.FuncLit); nested && recovers(lit.Body) {
			return false
		}
		found = found || isCallOf(n, "panic")
		return true
	})
	return found
}

// recoversVia is recovers for a goroutine that does its work through the
// function of f named via.
func recoversVia(f *ast.File, body *ast.BlockStmt, via string) bool {
	if via == "" {
		return recovers(body)
	}
	if body == nil || !recovers(bodyOf(f, ast.NewIdent(via))) {
		return false
	}
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		found = found || n != nil && isCallOf(n, via)
		return true
	})
	return found
}

func TestEverySessionGoroutineIsGuarded(t *testing.T) {
	fset := token.NewFileSet()
	seen := map[string]int{}
	for _, dir := range scannedPaths {
		err := filepath.WalkDir(filepath.Join("..", dir), func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return err
			}
			// Every platform's files: build tags do not matter to the parser.
			f, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
			if err != nil {
				return err
			}
			rel, err := filepath.Rel("..", path)
			if err != nil {
				return err
			}
			for fn, goroutines := range unguardedGoroutines(f) {
				key := filepath.ToSlash(rel) + " " + fn
				seen[key] += len(goroutines)
				allowed := allowedGoroutines[key]
				var at []string
				for _, g := range goroutines {
					pos := fset.Position(g.Pos()).String()
					at = append(at, pos)
					if allowed.count > 0 && !recoversVia(f, bodyOf(f, g), allowed.via) {
						t.Errorf("%s: this goroutine of %s is allowed without rtcguard because it recovers on its own, and it does not", pos, key)
					}
				}
				if n := allowed.count; len(at) > n {
					t.Errorf("%s starts %d goroutines without rtcguard, %d allowed: a panic there ends a helper with Go's own exit code\n\t%s",
						key, len(at), n, strings.Join(at, "\n\t"))
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for key, allowed := range allowedGoroutines {
		if seen[key] < allowed.count {
			t.Errorf("%s: %d goroutines allowed, %d found; lower the count", key, allowed.count, seen[key])
		}
	}
}

func TestUnguardedGoroutinesAreFound(t *testing.T) {
	const src = `package p
func bad() {
	go func() {}()
	go s.loop()
	time.AfterFunc(d, func() {})
	context.AfterFunc(ctx, stop)
	wg.Go(func() { go s.nested() })
}
func good() {
	go rtcguard.Func("a", s.loop)()
	go rtcguard.Func1("b", s.stop)(reason)
	time.AfterFunc(d, rtcguard.Func("c", func() {}))
	wg.Go(rtcguard.Func("d", s.loop))
}`
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "p.go", src, parser.SkipObjectResolution)
	if err != nil {
		t.Fatal(err)
	}
	got := unguardedGoroutines(f)
	if len(got["bad"]) != 6 || len(got["good"]) != 0 {
		t.Fatalf("found %v, want 6 in bad and none in good", got)
	}
}

func TestRecoversSeesTheRecover(t *testing.T) {
	const src = `package p
func yesRecoverer() { defer wg.Done(); defer observability.Recoverer("x"); loop() }
func yesLiteral() { defer func() { if r := recover(); r != nil { log(r) } }(); loop() }
func yesReported() { defer func() { if r := recover(); r != nil { func() { defer observability.Recoverer("x"); panic(r) }() } }(); loop() }
func noDefer() { observability.Recoverer("x"); loop() }
func noRecover() { defer wg.Done(); loop() }
func noNested() { defer func() { func() { recover() }() }(); loop() }
func noPanicAgain() { defer func() { if r := recover(); r != nil { panic(r) } }(); loop() }
func noInner() { func() { defer observability.Recoverer("x") }(); loop() }
func viaYes() { work(yesLiteral) }
func work(fn func()) { defer func() { recover() }(); fn() }
func viaNo() { loop() }`
	f, err := parser.ParseFile(token.NewFileSet(), "p.go", src, parser.SkipObjectResolution)
	if err != nil {
		t.Fatal(err)
	}
	for _, decl := range f.Decls {
		fn := decl.(*ast.FuncDecl)
		name := fn.Name.Name
		switch {
		case strings.HasPrefix(name, "yes"), strings.HasPrefix(name, "no"):
			if got, want := recovers(fn.Body), strings.HasPrefix(name, "yes"); got != want {
				t.Errorf("recovers(%s) = %v, want %v", name, got, want)
			}
		case strings.HasPrefix(name, "via"):
			if got, want := recoversVia(f, fn.Body, "work"), name == "viaYes"; got != want {
				t.Errorf("recoversVia(%s) = %v, want %v", name, got, want)
			}
		}
	}
}
