package rtcguard

import (
	"fmt"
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
// on its own and the helper can go on without it.
var allowedGoroutines = map[string]struct {
	count  int
	reason string
}{
	"desktop/session_stream.go startStreaming":   {4, "the capture, metrics, adaptive and cursor loops recover with observability.Recoverer and leave the helper running"},
	"desktop/locked_thread.go startLockedThread": {1, "every work item recovers and hands its panic to the caller as an error"},
}

// unguardedGoroutines returns the position of every goroutine f starts without
// rtcguard, by enclosing function: a go statement, or a function given to
// time.AfterFunc, context.AfterFunc or a WaitGroup's Go.
func unguardedGoroutines(fset *token.FileSet, f *ast.File) map[string][]string {
	found := map[string][]string{}
	for _, decl := range f.Decls {
		where := "(package level)"
		if fn, ok := decl.(*ast.FuncDecl); ok {
			where = fn.Name.Name
		}
		note := func(n ast.Node) {
			found[where] = append(found[where], fset.Position(n.Pos()).String())
		}
		ast.Inspect(decl, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.GoStmt:
				if !isGuarded(n.Call.Fun) {
					note(n)
				}
			case *ast.CallExpr:
				sel, ok := n.Fun.(*ast.SelectorExpr)
				if !ok || len(n.Args) == 0 {
					return true
				}
				if (sel.Sel.Name == "AfterFunc" || sel.Sel.Name == "Go") && !isGuarded(n.Args[len(n.Args)-1]) {
					note(n)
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

func TestEverySessionGoroutineIsGuarded(t *testing.T) {
	fset := token.NewFileSet()
	seen := map[string]int{}
	for _, dir := range []string{"desktop", "clipboard"} {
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
			for fn, at := range unguardedGoroutines(fset, f) {
				key := filepath.ToSlash(rel) + " " + fn
				seen[key] += len(at)
				if n := allowedGoroutines[key].count; len(at) > n {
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
	got := unguardedGoroutines(fset, f)
	if len(got["bad"]) != 6 || len(got["good"]) != 0 {
		t.Fatal(fmt.Sprintf("found %v, want 6 in bad and none in good", got))
	}
}
