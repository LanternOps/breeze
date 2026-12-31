package desktop

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Every helper that passes ...uintptr on to a system call needs the
// uintptrescapes directive, or the results of the call can get lost (see
// comCall). The helpers are Windows code, so this reads the source and runs
// everywhere.
func TestUintptrHelpersKeepPointersAlive(t *testing.T) {
	found := 0
	err := filepath.WalkDir(filepath.Join("..", "..", ".."), func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, "_windows.go") {
			return err
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, path, nil, parser.ParseComments|parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || !takesVariadicUintptr(fn) {
				continue
			}
			found++
			if fn.Doc == nil || !slices.ContainsFunc(fn.Doc.List, func(c *ast.Comment) bool { return c.Text == "//go:uintptrescapes" }) {
				t.Errorf("%s: %s needs //go:uintptrescapes", fset.Position(fn.Pos()), fn.Name.Name)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if found == 0 {
		t.Fatal("found no helper; does the test still read the agent's source?")
	}
}

func takesVariadicUintptr(fn *ast.FuncDecl) bool {
	params := fn.Type.Params.List
	if len(params) == 0 {
		return false
	}
	variadic, ok := params[len(params)-1].Type.(*ast.Ellipsis)
	if !ok {
		return false
	}
	elem, ok := variadic.Elt.(*ast.Ident)
	return ok && elem.Name == "uintptr"
}
