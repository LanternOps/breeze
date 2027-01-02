package patching

import (
	"errors"
	"fmt"
	"time"
)

const (
	wuServiceStartTimeout = 30 * time.Second
	wuServicePollInterval = 1 * time.Second
)

// wuServiceState is a Windows service state. The values are those of
// SERVICE_STATUS.dwCurrentState (and so of svc.State), declared here so that
// the start logic below can be tested on every platform.
type wuServiceState uint32

const (
	wuServiceStopped         wuServiceState = 1
	wuServiceStartPending    wuServiceState = 2
	wuServiceStopPending     wuServiceState = 3
	wuServiceRunning         wuServiceState = 4
	wuServiceContinuePending wuServiceState = 5
	wuServicePausePending    wuServiceState = 6
	wuServicePaused          wuServiceState = 7
)

func (s wuServiceState) String() string {
	switch s {
	case wuServiceStopped:
		return "Stopped"
	case wuServiceStartPending:
		return "StartPending"
	case wuServiceStopPending:
		return "StopPending"
	case wuServiceRunning:
		return "Running"
	case wuServiceContinuePending:
		return "ContinuePending"
	case wuServicePausePending:
		return "PausePending"
	case wuServicePaused:
		return "Paused"
	default:
		return fmt.Sprintf("Unknown(%d)", uint32(s))
	}
}

// errWUServiceAlreadyRunning is what Start returns when the service has an
// instance already, which includes one that is still starting or stopping.
var errWUServiceAlreadyRunning = errors.New("an instance of the service is already running")

// wuServiceControl is the part of the service manager that ensureWUServiceRunning needs.
type wuServiceControl interface {
	State() (wuServiceState, error)
	Start() error
}

// ensureWUServiceRunning brings wuauserv to Running and returns a message that
// describes how. It starts the service only when it is not on its way to
// another state: a service that is starting only needs time, and one that is
// stopping can be started once it has stopped. Each wait, for a state change
// and after a start of our own, lasts at most wuServiceStartTimeout.
func ensureWUServiceRunning(service wuServiceControl, now func() time.Time, sleep func(time.Duration)) (string, error) {
	started := false
	waited := false
	deadline := now().Add(wuServiceStartTimeout)

	for {
		state, err := service.State()
		if err != nil {
			return "", fmt.Errorf("failed to query wuauserv status: %w", err)
		}

		switch state {
		case wuServiceRunning:
			if started || waited {
				return "wuauserv started successfully", nil
			}
			return "wuauserv is running", nil
		case wuServiceStartPending, wuServiceStopPending, wuServiceContinuePending:
			// Start would fail with "already running". Wait for the change.
		default:
			if started {
				break
			}
			err := service.Start()
			switch {
			case err == nil:
				started = true
				deadline = now().Add(wuServiceStartTimeout)
			case state == wuServiceStopped && errors.Is(err, errWUServiceAlreadyRunning):
				// Something else started it after we read the state.
			default:
				return "", fmt.Errorf("wuauserv is %s and failed to start: %w", state, err)
			}
		}

		if !now().Before(deadline) {
			return "", fmt.Errorf("wuauserv did not reach running state within %s (state: %s)", wuServiceStartTimeout, state)
		}
		waited = true
		sleep(wuServicePollInterval)
	}
}
