package netguard

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/netattach"
)

func (w *world) starts() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.watchStarts
}

func TestHub_WatcherStartedOnce(t *testing.T) {
	w := ethernet(t)
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			s, err := Begin(context.Background(), []ExpectedGateway{gwA})
			if err != nil {
				t.Error(err)
				return
			}
			s.Close()
		})
	}
	wg.Wait()
	begin(t)
	waitFor(t, "the watcher to start", func() bool { return w.starts() > 0 })
	if n := w.starts(); n != 1 {
		t.Fatalf("started %d watchers", n)
	}
}

func TestHub_WatcherExitCancelsSessions(t *testing.T) {
	for name, end := range map[string]error{"error": errors.New("socket closed"), "no error": nil} {
		t.Run(name, func(t *testing.T) {
			w := ethernet(t)
			s := begin(t)
			w.exit <- end
			<-s.Context().Done()
			if context.Cause(s.Context()) != ErrNetworkChanged {
				t.Fatal(context.Cause(s.Context()))
			}
		})
	}
}

func TestHub_WatcherPanicCancelsSessions(t *testing.T) {
	ethernet(t)
	release := make(chan struct{})
	watchChanges = func(context.Context, func()) error { <-release; panic("watcher") }
	s := begin(t)
	close(release)
	<-s.Context().Done()
	if !changed(s) {
		t.Fatal(context.Cause(s.Context()))
	}
}

func TestHub_RecheckPanicCancelsSessions(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	inner := currentAttachments
	currentAttachments = func(context.Context) ([]netattach.Attachment, bool, error) { panic("reader") }
	w.fire(t)
	<-s.Context().Done()
	waitRecheck(t)
	currentAttachments = inner
	if !changed(s) {
		t.Fatal(context.Cause(s.Context()))
	}
	s = begin(t) // and the hub still works
	w.apply(dropIndex(4))
	w.fire(t)
	waitRecheck(t)
	if !changed(s) {
		t.Fatal("no recheck after a panic")
	}
}

func hubWatching() bool {
	sharedHub.mu.Lock()
	defer sharedHub.mu.Unlock()
	return sharedHub.watching
}

func TestHub_StopsAfterMaxStarts(t *testing.T) {
	w := ethernet(t)
	maxWatchStarts = 3
	broken := errors.New("no slot")
	watchChanges = func(context.Context, func()) error {
		w.mu.Lock()
		defer w.mu.Unlock()
		w.watchStarts++
		return broken
	}
	for i := range 6 {
		s, err := Begin(context.Background(), []ExpectedGateway{gwA})
		if s != nil { // the failure came in after Begin
			<-s.Context().Done()
			if !changed(s) {
				t.Fatal(context.Cause(s.Context()))
			}
		}
		if i >= 3 && (!errors.Is(err, ErrWatchUnavailable) || !errors.Is(err, broken)) {
			t.Fatalf("Begin %d: %v", i+1, err)
		}
		waitFor(t, "the watcher to end", func() bool { return !hubWatching() })
	}
	if n := w.starts(); n != 3 {
		t.Fatalf("started %d watchers, want 3", n)
	}
	if watchStartLimit("windows") != 3 || watchStartLimit("linux") != 0 || watchStartLimit("darwin") != 0 {
		t.Fatal("the limit is for Windows, where each start uses a callback slot for good")
	}
}

func TestHub_RestartsOnlyAfterTheDelay(t *testing.T) {
	w := ethernet(t)
	begin(t)
	w.exit <- errors.New("gone")
	waitFor(t, "the watcher to end", func() bool { return !hubWatching() })
	watchRestartDelay = time.Hour
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.Is(err, ErrWatchUnavailable) || w.proveCalls(4) != 1 {
		t.Fatal(err)
	}
	watchRestartDelay = 0
	begin(t)
	waitFor(t, "the second watcher", func() bool { return w.starts() == 2 })
}

// A burst of reports costs a few reads, not one each.
func TestHub_BurstIsCoalesced(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.mu.Lock()
	before := w.reads
	w.mu.Unlock()
	for range 500 {
		w.fire(t)
	}
	waitRecheck(t)
	w.mu.Lock()
	reads := w.reads - before
	w.mu.Unlock()
	if reads == 0 || reads > 20 || s.Context().Err() != nil {
		t.Fatalf("%d reads, %v", reads, s.Context().Err())
	}
}

func TestHub_NothingIsReadWithoutASession(t *testing.T) {
	w := ethernet(t)
	begin(t).Close()
	waitRecheck(t)
	w.mu.Lock()
	before := w.reads
	w.mu.Unlock()
	w.fire(t)
	waitRecheck(t)
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.reads != before {
		t.Fatal("read the attachments for nobody")
	}
}

// However a session ends, it leaves only the one watcher of the process.
func TestSession_LeavesNoGoroutine(t *testing.T) {
	w := ethernet(t)
	begin(t).Close()
	waitFor(t, "the watcher to start", func() bool { return w.starts() == 1 })
	waitRecheck(t)
	before := runtime.NumGoroutine()
	for range 10 {
		closed := begin(t)
		closed.Close()

		lost := begin(t)
		w.apply(setCachedMAC(4, otherMAC))
		w.fire(t)
		<-lost.Context().Done()
		w.apply(setCachedMAC(4, goodMAC))
		waitRecheck(t)

		failed := begin(t)
		w.setProofErr(4, errDenied)
		_ = failed.Reprove(context.Background())
		failed.Close()
		_, _ = Begin(context.Background(), []ExpectedGateway{gwA})
		w.setProof(4, goodMAC)

		ctx, cancel := context.WithCancel(context.Background())
		abandoned, err := Begin(ctx, []ExpectedGateway{gwA})
		if err != nil {
			t.Fatal(err)
		}
		cancel()
		<-abandoned.Context().Done()
		abandoned.Close()
	}
	waitFor(t, "the goroutines to end", func() bool { return runtime.NumGoroutine() <= before })
	sharedHub.mu.Lock()
	defer sharedHub.mu.Unlock()
	if len(sharedHub.sessions) != 0 {
		t.Fatalf("%d sessions left", len(sharedHub.sessions))
	}
}

// Only a test replaces the real functions: no other file assigns the variables
// that hold them, or takes their address.
func TestSeamsAreSetOnlyByTests(t *testing.T) {
	seams := map[string]bool{"currentAttachments": true, "proveGateway": true, "watchChanges": true, "readNameservers": true,
		"maxWatchStarts": true, "watchRestartDelay": true, "sharedHub": true}
	paths, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	declared := 0
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.ValueSpec:
				for _, name := range n.Names {
					if seams[name.Name] {
						declared++
					}
				}
			case *ast.AssignStmt:
				for _, l := range n.Lhs {
					if id, ok := l.(*ast.Ident); ok && seams[id.Name] {
						t.Errorf("%s is assigned outside a test", id.Name)
					}
				}
			case *ast.UnaryExpr:
				if id, ok := n.X.(*ast.Ident); ok && n.Op == token.AND && seams[id.Name] {
					t.Errorf("the address of %s is taken", id.Name)
				}
			}
			return true
		})
	}
	if declared != len(seams) {
		t.Fatalf("found %d of %d variables", declared, len(seams))
	}
}
