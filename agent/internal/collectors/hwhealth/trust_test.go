package hwhealth

import (
	"context"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// allowAnyTool lets a test use a program from its own temporary folder.
func allowAnyTool(t *testing.T) {
	t.Helper()
	oldLocate, oldHold := locateTool, holdTool
	t.Cleanup(func() { locateTool, holdTool = oldLocate, oldHold })
	locateTool = func(place toolPlace) (string, error) {
		path := filepath.Join(place.dir, place.name)
		if place.dir == "" {
			return "", fs.ErrNotExist
		}
		_, err := os.Stat(path)
		return path, err
	}
	holdTool = func(path string) (heldProgram, error) { return heldProgram{path: path}, nil }
}

func TestSelectTool(t *testing.T) {
	results := map[string]error{
		"good": nil, "missing": fs.ErrNotExist, "busy": errors.New("in use"),
		"open": fmt.Errorf("%w: others can change it", errToolRefused),
		"link": fmt.Errorf("%w: a link", errNotLookedAt),
	}
	locate := func(p toolPlace) (string, error) { return p.dir, results[p.dir] }
	for _, tc := range []struct {
		name   string
		places []toolPlace
		path   string
		reason string
		retry  bool
	}{
		{"nothing found is not a refusal", []toolPlace{{dir: "missing"}}, "", "", false},
		{"a refused copy does not hide a good one", []toolPlace{{dir: "open"}, {dir: "busy"}, {dir: "good"}}, "good", "", false},
		{"the first reason is kept", []toolPlace{{dir: "missing"}, {dir: "open"}, {dir: "link"}}, "", "others can change it", false},
		{"a link in a shared folder says nothing", []toolPlace{{dir: "link"}}, "", "", false},
		{"a link in the tool's own folder is reported", []toolPlace{{dir: "link", own: true}}, "", "a link", false},
		{"a refusal in a shared folder is reported", []toolPlace{{dir: "open"}}, "", "others can change it", false},
		{"a busy tool is tried again", []toolPlace{{dir: "busy"}}, "", "in use", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := selectTool(tc.places, locate)
			if got.Path != tc.path || got.Available != (tc.path != "") || got.retry != tc.retry ||
				(got.Refused == "") != (tc.reason == "") || !strings.Contains(got.Refused, tc.reason) {
				t.Fatalf("%+v", got)
			}
		})
	}
}

func TestBusyToolIsNotCached(t *testing.T) {
	calls := 0
	d := detection{}
	probe := func() Availability { calls++; return Availability{Refused: "in use", retry: calls == 1} }
	now := time.Unix(1000, 0)
	for range 3 {
		d.get(now, probe)
		now = now.Add(time.Minute)
	}
	if calls != 2 {
		t.Fatalf("detected %d times, want 2: again after the busy result, then from the cache", calls)
	}
}

func TestRunToolChecksAgainBeforeStarting(t *testing.T) {
	allowAnyTool(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	released := 0
	holdTool = func(string) (heldProgram, error) { return heldProgram{path: self, release: func() { released++ }}, nil }
	r, err := runTool(context.Background(), 5*time.Second, "asked-for", "-test.run=TestRunnerChild", "--", "hw-child", "exit")
	if err != nil || r.ExitCode != 8 || released != 1 {
		t.Fatalf("the held path must be started and released once: %+v %v released=%d", r, err, released)
	}
	holdTool = func(string) (heldProgram, error) { return heldProgram{}, errors.New("not protected") }
	r, err = runTool(context.Background(), 5*time.Second, self, "-test.run=TestRunnerChild", "--", "hw-child", "exit")
	if err == nil || !strings.Contains(err.Error(), "not protected") || r.ExitCode != -1 || len(r.Stdout) != 0 {
		t.Fatalf("a program that no longer passes must not start: %+v %v", r, err)
	}
	// The reason must reach the report of the sources that collect warnings.
	src := newSSACLI(nil)
	if _, err := src.Collect(context.Background(), Availability{Path: self, Available: true}); err == nil || !strings.Contains(err.Error(), "not protected") {
		t.Fatalf("the reason is lost: %v", err)
	}
}

type refusableStub struct {
	kind  Kind
	tier  Tier
	a     Availability
	calls *int
}

func (s refusableStub) Name() Kind                          { return s.kind }
func (s refusableStub) Tier() Tier                          { return s.tier }
func (s refusableStub) Detect(context.Context) Availability { return s.a }
func (s refusableStub) Collect(context.Context, Availability) (Result, error) {
	*s.calls++
	return Result{Complete: true}, nil
}

func TestCollectorReportsRefusedTools(t *testing.T) {
	refused := Availability{Refused: "tool skipped: folder: not protected"}
	installed := Availability{Path: "tool", Available: true}
	for _, tc := range []struct {
		name    string
		sources map[Kind]Availability
		tiers   []Tier
		want    map[Kind]SourceStatus
	}{
		{"refused alone is a failure", map[Kind]Availability{"storcli": refused}, []Tier{TierRAID}, map[Kind]SourceStatus{"storcli": "failed"}},
		{"another tool takes over", map[Kind]Availability{"storcli": refused, "omreport": installed}, []Tier{TierRAID}, map[Kind]SourceStatus{"storcli": "failed", "omreport": "ok"}},
		{"refused with a working tool of its family", map[Kind]Availability{"storcli": refused, "perccli": installed}, []Tier{TierRAID}, map[Kind]SourceStatus{"storcli": "superseded", "perccli": "ok"}},
		{"not reported for a tier that did not run", map[Kind]Availability{"smartctl": refused, "ssacli": installed}, []Tier{TierRAID}, map[Kind]SourceStatus{"ssacli": "ok"}},
		{"missing is still unavailable", map[Kind]Availability{"storcli": {}, "ssacli": installed}, []Tier{TierRAID}, map[Kind]SourceStatus{"storcli": "unavailable", "ssacli": "ok"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := map[Kind]*int{}
			sources := []Source{}
			for _, kind := range []Kind{"storcli", "perccli", "omreport", "ssacli", "smartctl"} {
				a, ok := tc.sources[kind]
				if !ok {
					continue
				}
				tier := TierRAID
				if kind == "smartctl" {
					tier = TierDisk
				}
				calls[kind] = new(int)
				sources = append(sources, refusableStub{kind, tier, a, calls[kind]})
			}
			c := New(Options{DataDir: t.TempDir(), Sources: sources})
			for cycle := range 2 {
				snap, err := c.Run(context.Background(), tc.tiers)
				if err != nil || snap == nil {
					t.Fatalf("cycle %d: %v %v", cycle, snap, err)
				}
				got := map[Kind]SourceStatus{}
				for _, s := range snap.Sources {
					got[s.Source] = s.Status
					if tc.sources[s.Source].Refused != "" && !strings.Contains(s.Error+strings.Join(s.Warnings, " "), "not protected") {
						t.Fatalf("the reason is missing: %+v", s)
					}
				}
				if len(got) != len(tc.want) {
					t.Fatalf("cycle %d: got %v want %v", cycle, got, tc.want)
				}
				for k, status := range tc.want {
					if got[k] != status {
						t.Fatalf("cycle %d: got %v want %v", cycle, got, tc.want)
					}
				}
			}
			for kind, n := range calls {
				if tc.sources[kind].Refused != "" && *n != 0 {
					t.Fatalf("%s was run although it was refused", kind)
				}
			}
		})
	}
}

// Every program this package starts goes through runProgram, and every tool
// that is searched for goes through lookupTool, which checks it.
func TestToolsAreFoundAndStartedInOnePlace(t *testing.T) {
	allowed := map[string][]string{
		"exec.LookPath":            {"trust_other.go"},
		"procspawn.CommandContext": {"runner.go"},
	}
	files, err := filepath.Glob("*.go")
	if err != nil || len(files) < 20 {
		t.Fatalf("found %d files: %v", len(files), err)
	}
	seen := map[string]bool{}
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.SelectorExpr:
				pkg, ok := n.X.(*ast.Ident)
				if !ok {
					return true
				}
				call := pkg.Name + "." + n.Sel.Name
				watched := pkg.Name == "procspawn" || slices.Contains([]string{"exec.LookPath", "exec.Command", "exec.CommandContext", "os.StartProcess"}, call)
				if !watched {
					return true
				}
				seen[call] = true
				if !slices.Contains(allowed[call], name) {
					t.Errorf("%s uses %s; find tools with lookupTool and start them with runTool", name, call)
				}
			case *ast.CallExpr:
				if fn, ok := n.Fun.(*ast.Ident); ok && fn.Name == "runProgram" && name != "runner.go" && name != "runner_windows.go" {
					t.Errorf("%s calls runProgram, which does not check the program; use runTool", name)
				}
			}
			return true
		})
	}
	for call := range allowed {
		if !seen[call] {
			t.Errorf("%s was not found at all; this test no longer looks at the right code", call)
		}
	}
}
