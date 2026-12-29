package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/tools/agentsim/sim"
)

func TestParseFlagsTakesSecretsFromTheEnvironment(t *testing.T) {
	env := map[string]string{
		"AGENTSIM_SERVER":                "http://localhost:9",
		"AGENTSIM_ENROLLMENT_KEY":        "key-from-env",
		"BREEZE_AGENT_ENROLLMENT_SECRET": "secret-from-env",
	}
	cfg, err := parseFlags([]string{"--agents", "200", "--duration", "20m", "--cadence", "heartbeat=30s"},
		func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ServerURL != "http://localhost:9" || cfg.EnrollmentKey != "key-from-env" || cfg.EnrollmentSecret != "secret-from-env" {
		t.Fatalf("env defaults not applied: %+v", cfg)
	}
	if cfg.Agents != 200 || cfg.Duration != 20*time.Minute || cfg.Cadence.Heartbeat != 30*time.Second {
		t.Fatalf("flags not applied: agents %d duration %s heartbeat %s", cfg.Agents, cfg.Duration, cfg.Cadence.Heartbeat)
	}
}

func TestParseFlagsRejectsAnInvalidConfig(t *testing.T) {
	if _, err := parseFlags([]string{"--agents", "0"}, func(string) string { return "" }); err == nil {
		t.Fatal("want a validation error")
	}
}

func TestParseFlagsLoadsAStormAndGates(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "s.json")
	if err := os.WriteFile(path, []byte(`{"name":"drop","events":[{"name":"drop","at":"2m","start":[{"internal":"drop-sockets"}]}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"AGENTSIM_SERVER": "http://localhost:9", "METRICS_SCRAPE_TOKEN": "tok"}
	cfg, err := parseFlags([]string{"--duration", "10m", "--storm", path, "--gate-heartbeat-p95", "1s",
		"--gate-pool-min-ratio", "0.8", "--legacy-retry-fraction", "0.25", "--pre-w09-fraction", "0.5"}, func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Storm == nil || cfg.Storm.Name != "drop" || cfg.ScrapeToken != "tok" || cfg.Gates.HeartbeatP95 != time.Second ||
		cfg.Gates.PoolMinRatio != 0.8 || cfg.LegacyRetryFraction != 0.25 || cfg.PreW09Fraction != 0.5 || cfg.StormPath != path {
		t.Fatalf("%+v", cfg)
	}
}

// The scenario's ${STORM_*} expansion reads the same environment as every
// other flag default, not the process environment behind its back.
func TestParseFlagsExpandsStormVarsFromGetenv(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.json")
	if err := os.WriteFile(path, []byte(`{"name":"k","events":[{"name":"k","at":"2m","start":[{"exec":["docker","kill","${STORM_API}"]}]}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"AGENTSIM_SERVER": "http://localhost:9", "STORM_API": "proj-api-1"}
	cfg, err := parseFlags([]string{"--duration", "10m", "--storm", path}, func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Storm.Events[0].Start[0].Exec[2]; got != "proj-api-1" {
		t.Fatalf("expanded %q", got)
	}
	if _, err := parseFlags([]string{"--duration", "10m", "--storm", path}, func(k string) string {
		return map[string]string{"AGENTSIM_SERVER": "http://localhost:9"}[k]
	}); err == nil || !strings.Contains(err.Error(), "STORM_API") {
		t.Fatalf("an unset STORM_API must be refused, got %v", err)
	}
}

func TestExitCodeForAFailedStormGate(t *testing.T) {
	if exitCode(sim.Report{Storm: &sim.StormReport{Pass: false}}, nil) != 3 {
		t.Fatal("a failed gate exits 3")
	}
	if exitCode(sim.Report{Storm: &sim.StormReport{Pass: true}}, nil) != 0 || exitCode(sim.Report{}, nil) != 0 {
		t.Fatal("pass or no storm exits 0")
	}
	if exitCode(sim.Report{}, errors.New("x")) != 1 {
		t.Fatal("a run error exits 1")
	}
}

func TestPrintStormDryRun(t *testing.T) {
	sc := sim.Scenario{Name: "k", Events: []sim.Event{{Name: "k", At: sim.Duration{D: 3 * time.Minute}, Hold: sim.Duration{D: 5 * time.Second},
		Start: []sim.Action{{Exec: []string{"docker", "kill", "c1"}}}, End: []sim.Action{{Exec: []string{"docker", "start", "c1"}}}}}}
	var buf bytes.Buffer
	printDryRun(&buf, sc)
	out := buf.String()
	if !strings.Contains(out, "+3m0s") || !strings.Contains(out, "docker kill c1") || !strings.Contains(out, "+3m5s") || !strings.Contains(out, "docker start c1") {
		t.Fatalf("dry run output:\n%s", out)
	}
}

func TestParseFlagsCadenceProfile(t *testing.T) {
	env := func(string) string { return "" }
	cfg, err := parseFlags([]string{"--server", "http://localhost:8080"}, env)
	if err != nil || cfg.CadenceProfile != sim.ProfileCurrent || cfg.Cadence.UnifiIdle == 0 || !cfg.Cadence.CrawlConfigFromServer {
		t.Fatalf("default must be the current agent: %v %+v", err, cfg.Cadence)
	}
	cfg, err = parseFlags([]string{"--server", "http://localhost:8080", "--cadence-profile", "legacy", "--cadence", "heartbeat=30s"}, env)
	if err != nil || cfg.Cadence.UnifiIdle != 0 || cfg.Cadence.CrawlConfigFromServer || cfg.Cadence.Heartbeat != 30*time.Second {
		t.Fatalf("legacy profile with an override: %v %+v", err, cfg.Cadence)
	}
	if _, err := parseFlags([]string{"--server", "http://localhost:8080", "--cadence-profile", "nope"}, env); err == nil {
		t.Fatal("an unknown profile must be rejected")
	}
}

func TestParseFlagsSetsEveryFault(t *testing.T) {
	cfg, err := parseFlags([]string{"--fault-drop-command", "0.1", "--fault-drop-result", "0.2", "--fault-kill", "0.3", "--fault-reinstall", "0.4"},
		func(k string) string { return map[string]string{"AGENTSIM_SERVER": "http://localhost:9"}[k] })
	if err != nil {
		t.Fatal(err)
	}
	if want := (sim.Faults{DropCommand: 0.1, DropResult: 0.2, Kill: 0.3, Reinstall: 0.4}); cfg.Faults != want {
		t.Fatalf("faults %+v, want %+v", cfg.Faults, want)
	}
}

// Whatever keeps a run from being a pass is named on the terminal.
func TestSummaryNamesWhatIsWrong(t *testing.T) {
	r := sim.Report{
		Ledger:    &sim.LedgerReport{UnfoundDispatches: 11, Rows: sim.LedgerRows{HeldAtRunEnd: 12, CompletedUnproven: 13, NotReceivedUnproven: 14, OtherTerminal: 15}},
		Reconcile: &sim.ReconcileReport{Hellos: 16, Requests: 17, Answered: 18},
	}
	r.WS.Connects = 19
	r.WS.FramesReceived = map[string]uint64{"error INVALID_MESSAGE": 20, "ping": 21}
	r.Commands.DispatchFailures = 22
	var out bytes.Buffer
	printSummary(&out, "p", r)
	for _, want := range []string{"WARNING: 11 dispatch", "still held 12 result", "WARNING: 13 completed", "WARNING: 14 row", "WARNING: 15 row",
		"16 hellos on 19 connects, 17 requests (18 answered)", "WARNING: 20 frame(s) from the server: error INVALID_MESSAGE", "WARNING: 22 dispatch"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("no %q in\n%s", want, out.String())
		}
	}
	if strings.Contains(out.String(), "WARNING: 21") {
		t.Error("an ordinary frame is not a warning")
	}
}
