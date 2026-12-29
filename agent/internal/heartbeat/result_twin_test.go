package heartbeat

import (
	"errors"
	"net/http"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// awaitTwins has the test wait at its end until every result that h submits
// beside the websocket is through: such a submission logs, into the buffer of a
// later test if that one has replaced the package's log, and it writes to the
// outbox. Call it before registering the cleanup that ends the commands of h,
// because cleanups run last to first.
func awaitTwins(t *testing.T, h *Heartbeat) {
	t.Helper()
	t.Cleanup(func() {
		through := make(chan struct{})
		go func() { defer close(through); h.twins.Wait() }()
		select {
		case <-through:
		case <-time.After(2 * time.Minute):
			t.Error("the submission of a result never ended")
		}
	})
}

// submissionUnderWay reports whether any goroutine is still in submitTwin.
func submissionUnderWay() bool {
	stacks := make([]byte, 1<<20)
	for {
		n := runtime.Stack(stacks, true)
		if n < len(stacks) {
			return strings.Contains(string(stacks[:n]), ".submitTwin(")
		}
		stacks = make([]byte, 2*len(stacks))
	}
}

// A command that came over the websocket has its result submitted over REST by a
// goroutine that HandleCommand does not wait for. When that submission fails, it
// logs; a later test may have replaced the package's log by then. So each harness
// waits for it as its test ends (#15187).
func TestSubmissionsEndBeforeTheirTestDoes(t *testing.T) {
	overTheOutbox := func(t *testing.T) *Heartbeat {
		return newDeliveryHeartbeat(t, "http://127.0.0.1:1", filepath.Join(t.TempDir(), "outbox"), completed)
	}
	overTheStore := func(t *testing.T) *Heartbeat {
		return startIntakeProcess(t, "http://127.0.0.1:1", t.TempDir(), nil).Heartbeat
	}
	for _, c := range []struct {
		name  string
		start func(t *testing.T) *Heartbeat
		want  string
	}{
		{"a result", overTheOutbox, "completed"},
		{"a result, with a command store", overTheStore, "completed"},
		{"a refusal, with a command store", func(t *testing.T) *Heartbeat {
			p := startIntakeProcess(t, "http://127.0.0.1:1", t.TempDir(), nil)
			p.store.hook(func(call, _ string) error {
				if call == "Intake" {
					return errors.New("disk full")
				}
				return nil
			}, nil)
			return p.Heartbeat
		}, "failed"},
		{"a result, with a vendor's process", func(t *testing.T) *Heartbeat {
			handlerRegistry[deliveryTestType] = func(*Heartbeat, Command) tools.CommandResult { return completed() }
			t.Cleanup(func() { delete(handlerRegistry, deliveryTestType) })
			return startAgentProcess(t, newVendorAPI(t), t.TempDir()).h
		}, "completed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Run("a test that does not wait", func(t *testing.T) {
				h := c.start(t)
				submitting, ending := make(chan struct{}), make(chan struct{})
				h.retryCfg.MaxRetries = 0
				h.client = &http.Client{Transport: eventLogsTestTransport(func(*http.Request) (*http.Response, error) {
					close(submitting)
					<-ending
					time.Sleep(200 * time.Millisecond) // a cleanup that does not wait is over by now
					return nil, errors.New("the server is gone")
				})}
				t.Cleanup(func() { close(ending) }) // the first cleanup to run
				res := h.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType,
					AgentSession: h.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
				if res.Status != c.want {
					t.Errorf("answered %+v, want it %s", res, c.want)
				}
				waitClosed(t, submitting, "the submission")
			})
			if submissionUnderWay() {
				t.Error("the test ended before the submission it started")
			}
		})
	}
}
