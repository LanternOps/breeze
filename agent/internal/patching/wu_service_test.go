package patching

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// fakeWUService plays a list of states, one per query, and stays on the last.
type fakeWUService struct {
	states    []wuServiceState
	queryErr  error
	startErrs []error // one per Start call; nil once the list has ended
	queries   int
	starts    int
	slept     time.Duration
	clock     time.Time
}

func (f *fakeWUService) State() (wuServiceState, error) {
	if f.queryErr != nil {
		return 0, f.queryErr
	}
	i := min(f.queries, len(f.states)-1)
	f.queries++
	return f.states[i], nil
}

func (f *fakeWUService) Start() error {
	f.starts++
	if f.starts <= len(f.startErrs) {
		return f.startErrs[f.starts-1]
	}
	return nil
}

func (f *fakeWUService) ensure() (string, error) {
	return ensureWUServiceRunning(f, func() time.Time { return f.clock }, func(d time.Duration) {
		f.slept += d
		f.clock = f.clock.Add(d)
	})
}

func TestEnsureWUServiceRunning(t *testing.T) {
	tests := []struct {
		name       string
		service    fakeWUService
		wantStarts int
		wantSlept  time.Duration
		wantMsg    string
		wantErr    string
	}{
		{
			name:    "already running",
			service: fakeWUService{states: []wuServiceState{wuServiceRunning}},
			wantMsg: "wuauserv is running",
		},
		{
			name:       "stopped is started",
			service:    fakeWUService{states: []wuServiceState{wuServiceStopped, wuServiceStartPending, wuServiceRunning}},
			wantStarts: 1,
			wantSlept:  2 * time.Second,
			wantMsg:    "wuauserv started successfully",
		},
		{
			name: "starting is waited for, not started again",
			service: fakeWUService{
				states:    []wuServiceState{wuServiceStartPending, wuServiceStartPending, wuServiceRunning},
				startErrs: []error{errWUServiceAlreadyRunning},
			},
			wantSlept: 2 * time.Second,
			wantMsg:   "wuauserv started successfully",
		},
		{
			name:       "stopping is started once it has stopped",
			service:    fakeWUService{states: []wuServiceState{wuServiceStopPending, wuServiceStopped, wuServiceRunning}},
			wantStarts: 1,
			wantSlept:  2 * time.Second,
			wantMsg:    "wuauserv started successfully",
		},
		{
			name: "started by something else between the query and the start",
			service: fakeWUService{
				states:    []wuServiceState{wuServiceStopped, wuServiceStartPending, wuServiceRunning},
				startErrs: []error{errWUServiceAlreadyRunning},
			},
			wantStarts: 1,
			wantSlept:  2 * time.Second,
			wantMsg:    "wuauserv started successfully",
		},
		{
			name: "the other instance stops again, so it is started here",
			service: fakeWUService{
				states:    []wuServiceState{wuServiceStopped, wuServiceStopped, wuServiceRunning},
				startErrs: []error{errWUServiceAlreadyRunning},
			},
			wantStarts: 2,
			wantSlept:  2 * time.Second,
			wantMsg:    "wuauserv started successfully",
		},
		{
			name:       "start is refused",
			service:    fakeWUService{states: []wuServiceState{wuServiceStopped}, startErrs: []error{errors.New("the service is disabled")}},
			wantStarts: 1,
			wantErr:    "wuauserv is Stopped and failed to start: the service is disabled",
		},
		{
			name:       "paused fails at once",
			service:    fakeWUService{states: []wuServiceState{wuServicePaused}, startErrs: []error{errWUServiceAlreadyRunning}},
			wantStarts: 1,
			wantErr:    "wuauserv is Paused and failed to start",
		},
		{
			name:      "never finishes starting",
			service:   fakeWUService{states: []wuServiceState{wuServiceStartPending}},
			wantSlept: 30 * time.Second,
			wantErr:   "did not reach running state within 30s (state: StartPending)",
		},
		{
			name:       "stays stopped after a start: started once, then times out",
			service:    fakeWUService{states: []wuServiceState{wuServiceStopped}},
			wantStarts: 1,
			wantSlept:  30 * time.Second,
			wantErr:    "did not reach running state within 30s (state: Stopped)",
		},
		{
			name:    "query fails",
			service: fakeWUService{queryErr: errors.New("access denied")},
			wantErr: "failed to query wuauserv status: access denied",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			msg, err := tt.service.ensure()
			if tt.wantErr == "" && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tt.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tt.wantErr)) {
				t.Fatalf("error = %v, want it to contain %q", err, tt.wantErr)
			}
			if msg != tt.wantMsg {
				t.Errorf("message = %q, want %q", msg, tt.wantMsg)
			}
			if tt.service.starts != tt.wantStarts {
				t.Errorf("Start called %d times, want %d", tt.service.starts, tt.wantStarts)
			}
			if tt.service.slept != tt.wantSlept {
				t.Errorf("waited %s, want %s", tt.service.slept, tt.wantSlept)
			}
		})
	}
}

// The wait after a start of our own is a full one, however long the service
// took to stop first.
func TestEnsureWUServiceRunningGivesTheStartItsOwnWait(t *testing.T) {
	states := make([]wuServiceState, 0, 50)
	for range 20 {
		states = append(states, wuServiceStopPending)
	}
	states = append(states, wuServiceStopped)
	for range 25 {
		states = append(states, wuServiceStartPending)
	}
	service := fakeWUService{states: append(states, wuServiceRunning)}

	if _, err := service.ensure(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if service.starts != 1 {
		t.Errorf("Start called %d times, want 1", service.starts)
	}
}
