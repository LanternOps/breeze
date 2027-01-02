package heartbeat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	neturl "net/url"
	"runtime/debug"
	"strconv"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/snmppoll"
	"github.com/breeze-rmm/agent/internal/wire"
)

func init() {
	handlerRegistry[tools.CmdSnmpPollGuarded] = handleSnmpPollGuarded
	handlerRegistry[tools.CmdNetworkPingGuarded] = handleNetworkPingGuarded
	handlerRegistry[tools.CmdNetworkTcpCheckGuarded] = handleNetworkTcpCheckGuarded
	handlerRegistry[tools.CmdNetworkHttpCheckGuarded] = handleNetworkHttpCheckGuarded
	handlerRegistry[tools.CmdNetworkDnsCheckGuarded] = handleNetworkDnsCheckGuarded
}

// guardLease and guardAttempt are what the handlers need of netguard's.
type guardLease interface {
	Binding() netguard.Binding
	Attempt() (guardAttempt, error)
	Confirm(ctx context.Context, answered bool) error
	Release()
}

type guardAttempt interface {
	Context() context.Context
	Binding() netguard.Binding
	Nameservers() (servers []netip.AddrPort, own bool)
	NameserversMoved() (bool, error)
	WithTimeout(time.Duration) (context.Context, context.CancelFunc)
	Now() time.Time
	Fail(error)
	Failure() error
	Disturbed() bool
	End()
}

type liveLease struct{ *netguard.Lease }

func (l liveLease) Attempt() (guardAttempt, error) {
	a, err := l.Lease.Attempt()
	if err != nil {
		return nil, err // not a: a nil *Attempt in the interface is not nil
	}
	return a, nil
}

// Replaced only by tests (TestGuardedSeamsAreSetOnlyByTests).
var (
	acquireGuard = func(ctx context.Context, expected []netguard.ExpectedGateway) (guardLease, error) {
		l, err := netguard.Acquire(ctx, expected)
		if err != nil {
			return nil, err
		}
		return liveLease{l}, nil
	}
	newBoundNet = newBoundMonitorNet
)

// guardedRuns is how often a check runs at most: one that a network change disturbed,
// or that asked DNS servers which are no longer the interface's, is repeated once.
const guardedRuns = 2

var errDisturbed = fmt.Errorf("%w: the network changed while the check ran", netguard.ErrNetworkChanged)

// guardedCheck is one of the five commands: its base command behind a proven gateway.
type guardedCheck struct {
	// check refuses a payload before anything is sent.
	check func(payload map[string]any) error
	run   func(cmd Command, n monitorNet) tools.CommandResult
	// once: this payload must not be run a second time.
	once func(payload map[string]any) bool
}

func handleSnmpPollGuarded(_ *Heartbeat, cmd Command) tools.CommandResult {
	return runGuardedCheck(cmd, guardedCheck{check: checkSnmpPayload, run: runSnmpPoll})
}

func handleNetworkPingGuarded(_ *Heartbeat, cmd Command) tools.CommandResult {
	return runGuardedCheck(cmd, guardedCheck{check: checkTargetPayload, run: runNetworkPing})
}

func handleNetworkTcpCheckGuarded(_ *Heartbeat, cmd Command) tools.CommandResult {
	return runGuardedCheck(cmd, guardedCheck{check: checkTcpPayload, run: runNetworkTcpCheck})
}

func handleNetworkHttpCheckGuarded(_ *Heartbeat, cmd Command) tools.CommandResult {
	return runGuardedCheck(cmd, guardedCheck{check: checkHttpPayload, run: runNetworkHttpCheck, once: func(payload map[string]any) bool {
		switch tools.GetPayloadString(payload, "method", "GET") {
		case "", "GET", "HEAD":
			return false
		}
		return true
	}})
}

func handleNetworkDnsCheckGuarded(_ *Heartbeat, cmd Command) tools.CommandResult {
	return runGuardedCheck(cmd, guardedCheck{check: checkDnsPayload, run: runNetworkDnsCheck})
}

// runGuardedCheck proves the gateway, runs the check and decides whether its result
// counts. A result that counts carries verifiedNetwork, also a failed one; any other
// is a refusal, and never says "offline".
func runGuardedCheck(cmd Command, c guardedCheck) (res tools.CommandResult) {
	start := time.Now()
	elapsed := func() int64 { return time.Since(start).Milliseconds() }
	defer func() {
		if p := recover(); p != nil {
			// Neither the log nor the server gets the value: it may hold what the
			// check had in hand.
			slog.Error("guarded network check panicked", "commandId", cmd.ID, "type", fmt.Sprintf("%T", p), "stack", string(debug.Stack()))
			res = guardRefusal(errors.New("the guarded network check stopped on an internal error"), elapsed())
		}
	}()

	expected, err := parseExpectedNetwork(cmd.Payload)
	if checkErr := c.check(cmd.Payload); checkErr != nil {
		err = checkErr
	}
	if err != nil {
		res = tools.NewErrorResult(err, elapsed())
		res.ErrorCode = wire.ErrCodeInvalidArgument
		return res
	}
	lease, err := acquireGuard(context.Background(), expected)
	if err != nil {
		return guardRefusal(err, elapsed())
	}
	defer lease.Release()
	for run := 1; ; run++ {
		out, err := runGuardedOnce(cmd, c, lease)
		switch {
		case err != nil:
			return guardRefusal(err, elapsed())
		case out.answered || !out.disturbed:
			res = withVerifiedNetwork(cmd, out, lease.Binding())
			res.DurationMs = elapsed()
			return res
		case run == guardedRuns || c.once != nil && c.once(cmd.Payload):
			return guardRefusal(errDisturbed, elapsed())
		}
	}
}

// guardedOutcome is what one run found.
type guardedOutcome struct {
	res  tools.CommandResult
	body map[string]json.RawMessage // of a completed one
	// answered: the target is as it should be. disturbed: a change was reported
	// before the outcome was confirmed, or the DNS servers it asked are others now.
	answered, disturbed bool
}

// runGuardedOnce runs the check once. An error means that the outcome does not count.
func runGuardedOnce(cmd Command, c guardedCheck, lease guardLease) (guardedOutcome, error) {
	attempt, err := lease.Attempt()
	if err != nil {
		return guardedOutcome{}, err
	}
	defer attempt.End()
	out := guardedOutcome{res: c.run(cmd, newBoundNet(attempt))}
	attempt.End() // everything is closed before the last proof begins
	if err := attempt.Failure(); err != nil {
		if errors.Is(err, errNoServer) || errors.Is(err, errSystemName) || errors.Is(err, netguard.ErrNoNameserver) {
			if moved, _ := attempt.NameserversMoved(); moved { // the reason may be gone
				return guardedOutcome{disturbed: true}, nil
			}
		}
		return guardedOutcome{}, err
	}
	if out.res.Error == "" {
		if err := json.Unmarshal([]byte(out.res.Stdout), &out.body); err != nil {
			return guardedOutcome{}, errors.New("the result of the check could not be read")
		}
		out.answered = answeredWell(out.body)
	}
	moved := false
	if !out.answered {
		if moved, err = attempt.NameserversMoved(); err != nil {
			return guardedOutcome{}, err
		}
	}
	if err := lease.Confirm(context.Background(), out.answered); err != nil {
		return guardedOutcome{}, err
	}
	out.disturbed = moved || attempt.Disturbed()
	return out, nil
}

// answeredWell: a network check is "online", or an SNMP poll lost no answer on the
// way. A poll that did complete can still have rows without an answer.
func answeredWell(body map[string]json.RawMessage) bool {
	metrics, poll := body["metrics"]
	if !poll {
		return string(body["status"]) == `"online"`
	}
	var rows []struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(metrics, &rows) != nil {
		return false
	}
	for _, row := range rows {
		if row.Error == snmppoll.ErrCodeTimeout || row.Error == snmppoll.ErrCodeWalkFailed {
			return false
		}
	}
	return true
}

// withVerifiedNetwork puts the proof into the result. A completed one has its body in
// Stdout; that of a failed one is in Result, which both transports pass on (see
// guardRefusal).
func withVerifiedNetwork(cmd Command, out guardedOutcome, b netguard.Binding) tools.CommandResult {
	res := out.res
	if res.Error != "" {
		body := map[string]any{"verifiedNetwork": b.Verified()}
		if cmd.Type == tools.CmdSnmpPollGuarded {
			body["deviceId"], body["success"] = tools.GetPayloadString(cmd.Payload, "deviceId", ""), false
		}
		res.Stdout, res.Result = "", body
		return res
	}
	verified, err := json.Marshal(b.Verified())
	if err == nil {
		out.body["verifiedNetwork"] = verified
		return tools.NewSuccessResult(out.body, res.DurationMs)
	}
	return guardRefusal(errors.New("the proof could not be added to the result"), res.DurationMs)
}

func requireString(payload map[string]any, key string) (string, error) {
	value, bad := tools.RequirePayloadString(payload, key)
	if bad != nil {
		return "", errors.New(bad.Error)
	}
	return value, nil
}

func checkTargetPayload(payload map[string]any) error {
	target, err := requireString(payload, "target")
	if err == nil && isIPv6(target) {
		return errTargetIPv6
	}
	return err
}

func checkTcpPayload(payload map[string]any) error {
	if port := tools.GetPayloadInt(payload, "port", 443); port < 1 || port > 65535 {
		return fmt.Errorf("port must be 1-65535, got %d", port)
	}
	return checkTargetPayload(payload)
}

func checkSnmpPayload(payload map[string]any) error {
	if _, bad := parseSnmpPollRequest(payload); bad != nil {
		return errors.New(bad.Error)
	}
	return checkTargetPayload(payload)
}

func checkHttpPayload(payload map[string]any) error {
	raw, err := requireString(payload, "url")
	if err != nil {
		return err
	}
	url, err := neturl.Parse(raw)
	switch {
	case err != nil || url.Scheme != "http" && url.Scheme != "https" || url.Hostname() == "":
		return errors.New("url must be an http or https URL with a host") // not err: it quotes the URL
	case isIPv6(url.Hostname()):
		return errTargetIPv6
	}
	if text := url.Port(); text != "" {
		if port, err := strconv.ParseUint(text, 10, 16); err != nil || port == 0 {
			return errors.New("the port of the url must be 1-65535")
		}
	}
	return nil
}

func checkDnsPayload(payload map[string]any) error {
	if _, err := requireString(payload, "hostname"); err != nil {
		return err
	}
	if nameserver := tools.GetPayloadString(payload, "nameserver", ""); nameserver != "" {
		_, _, err := splitNameserver(nameserver)
		return err
	}
	return nil
}
