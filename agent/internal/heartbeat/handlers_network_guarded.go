package heartbeat

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"runtime/debug"
	"time"

	"github.com/breeze-rmm/agent/internal/discovery"
	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/wire"
)

// maxExpectedGateways is EXPECTED_GATEWAYS_MAX of the shared contract.
const maxExpectedGateways = 64

// guardSession is what the handler needs of a *netguard.Session.
type guardSession interface {
	Context() context.Context
	Binding() netguard.Binding
	Reprove(context.Context) error
	Close()
}

// Replaced only by tests (TestGuardedDiscoverySeamsAreSetOnlyByTests).
var (
	beginGuard = func(ctx context.Context, expected []netguard.ExpectedGateway) (guardSession, error) {
		s, err := netguard.Begin(ctx, expected)
		if err != nil {
			return nil, err // not s: a nil *Session in the interface is not nil
		}
		return s, nil
	}
	runGuardedScan = func(ctx context.Context, s *discovery.Scanner) ([]discovery.DiscoveredHost, error) {
		return s.ScanContext(ctx)
	}
	runCredentialedPass = func(ctx context.Context, s *discovery.Scanner, hosts []discovery.DiscoveredHost) ([]discovery.DiscoveredHost, error) {
		return s.CredentialedPassContext(ctx, hosts)
	}
)

// handleNetworkDiscoveryGuarded is network_discovery behind a proven gateway:
// prove, scan, prove, use the credentials, prove, post, return. When a proof
// fails or the interface changes, it stops, posts nothing more and returns no
// hosts, only why.
func handleNetworkDiscoveryGuarded(h *Heartbeat, cmd Command) (res tools.CommandResult) {
	start := time.Now()
	elapsed := func() int64 { return time.Since(start).Milliseconds() }
	defer func() {
		if p := recover(); p != nil {
			// Neither the log nor the server gets the value: it may hold what a
			// probe had in hand.
			slog.Error("guarded network discovery panicked", "commandId", cmd.ID, "type", fmt.Sprintf("%T", p), "stack", string(debug.Stack()))
			res = tools.NewErrorResult(errors.New("guarded network discovery stopped on an internal error"), elapsed())
		}
	}()

	expected, err := parseExpectedNetwork(cmd.Payload)
	if err != nil {
		res = tools.NewErrorResult(err, elapsed())
		res.ErrorCode = wire.ErrCodeInvalidArgument
		return res
	}
	scanConfig := discoveryScanConfig(cmd.Payload)
	scanner := discovery.NewScanner(scanConfig)
	targetCount, err := scanner.GuardedTargetCount() // before anything is sent
	if err != nil {
		return tools.NewErrorResult(err, elapsed())
	}

	sess, err := beginGuard(context.Background(), expected)
	if err != nil {
		return guardRefusal(err, elapsed())
	}
	defer sess.Close()
	ctx, binding := sess.Context(), sess.Binding()
	scanner.SetBind(&binding)

	// failed is the result of a stage that must end the run, or nil. A stage may
	// return without an error although the session ended in it.
	failed := func(err error) *tools.CommandResult {
		var out tools.CommandResult
		switch {
		case ctx.Err() != nil:
			out = guardRefusal(context.Cause(ctx), elapsed())
		case err != nil:
			out = tools.NewErrorResult(err, elapsed())
		default:
			return nil
		}
		return &out
	}
	reprove := func() *tools.CommandResult {
		if err := sess.Reprove(ctx); err != nil {
			out := guardRefusal(err, elapsed())
			return &out
		}
		return failed(nil)
	}

	if out := failed(nil); out != nil {
		return *out
	}
	hosts, err := runGuardedScan(ctx, scanner)
	if out := failed(err); out != nil {
		return *out
	}
	if out := reprove(); out != nil {
		return *out
	}
	hosts, err = runCredentialedPass(ctx, scanner, hosts)
	if out := failed(err); out != nil {
		return *out
	}
	scope := discoveryAdjacencyScope(cmd.Payload)
	physical := collectDiscoveryPhysical(scanner, ctx, hosts, scope.protocols, scope.contextKey)
	if out := failed(nil); out != nil {
		return *out
	}
	if out := reprove(); out != nil {
		return *out
	}

	jobID := tools.GetPayloadString(cmd.Payload, "jobId", "")
	legacy := legacyAdjacencyOf(physical)
	if scope.v2 && h != nil && jobID != "" && len(physical) > 0 {
		postAdjacencyV2(ctx, h, scope.dispatch, jobID, cmd.ID, physical, binding.Verified())
	}
	if out := failed(nil); out != nil {
		return *out
	}
	result := discoveryResult(jobID, hosts, targetCount, legacy)
	result["verifiedNetwork"] = binding.Verified()
	return tools.NewSuccessResult(result, elapsed())
}

// parseExpectedNetwork reads the gateways a guarded command accepts. One bad
// entry refuses the command: a shorter list is not what the server asked for.
func parseExpectedNetwork(payload map[string]any) ([]netguard.ExpectedGateway, error) {
	network, ok := payload["expectedNetwork"].(map[string]any)
	if !ok {
		return nil, errors.New("expectedNetwork must be an object")
	}
	list, ok := network["gateways"].([]any)
	if !ok || len(list) == 0 || len(list) > maxExpectedGateways {
		return nil, fmt.Errorf("expectedNetwork.gateways must list 1 to %d gateways", maxExpectedGateways)
	}
	out := make([]netguard.ExpectedGateway, 0, len(list))
	for i, item := range list {
		entry, _ := item.(map[string]any)
		text := func(key string) string { s, _ := entry[key].(string); return s }
		g := netguard.ExpectedGateway{NetworkID: text("networkId"), GatewayID: text("gatewayId")}
		if g.NetworkID == "" || g.GatewayID == "" {
			return nil, fmt.Errorf("expectedNetwork.gateways[%d] needs networkId and gatewayId", i)
		}
		var err error
		if g.Address, err = netip.ParseAddr(text("address")); err != nil || !g.Address.Is4() {
			return nil, fmt.Errorf("expectedNetwork.gateways[%d].address must be an IPv4 address", i)
		}
		if g.MAC, err = net.ParseMAC(text("mac")); err != nil || len(g.MAC) != 6 {
			return nil, fmt.Errorf("expectedNetwork.gateways[%d].mac must be a 6-byte MAC address", i)
		}
		out = append(out, g)
	}
	return out, nil
}

// guardRefusal is the result of a run the guard did not let happen or finish.
// The body is in Result, not Stdout: both transports pass that on with a
// failed status.
func guardRefusal(err error, durationMs int64) tools.CommandResult {
	res := tools.NewErrorResult(err, durationMs)
	var mismatch *netguard.MismatchError
	if !errors.As(err, &mismatch) {
		res.ErrorCode = wire.ErrCodeNetworkChanged
		return res
	}
	res.ErrorCode = wire.ErrCodeNetworkMismatch
	seen := mismatch.Observed[:min(len(mismatch.Observed), netguard.MaxObserved)]
	observed := make([]map[string]any, 0, len(seen))
	for _, o := range seen {
		var mac any // null: neither an answer nor a neighbour entry
		if len(o.MAC) > 0 {
			mac = o.MAC.String()
		}
		observed = append(observed, map[string]any{"interfaceName": o.InterfaceName, "address": o.Address.String(), "mac": mac})
	}
	res.Result = map[string]any{"observedGateways": observed}
	return res
}
