package tools

import (
	"errors"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/wire"
)

// Tag-free: these cover the systemd and launchd decisions behind Remote
// Tools → Services on every platform's CI (#13357).

func TestSystemdListStatus(t *testing.T) {
	tests := []struct {
		active, sub string
		want        string
	}{
		{"active", "running", "Running"},
		// One-shot unit with RemainAfterExit=yes: systemd reports it active.
		{"active", "exited", "Running"},
		{"reloading", "reload", "Running"},
		{"inactive", "dead", "Stopped"},
		{"failed", "failed", "Failed"},
		{"activating", "start", "Starting"},
		{"deactivating", "stop-sigterm", "Stopping"},
	}
	for _, tt := range tests {
		row := systemdUnitRow{Unit: "x.service", Load: "loaded", Active: tt.active, Sub: tt.sub}
		if got := systemdListStatus(row); got != tt.want {
			t.Errorf("systemdListStatus(%s/%s) = %q, want %q", tt.active, tt.sub, got, tt.want)
		}
	}
}

func TestSystemdStartupType(t *testing.T) {
	tests := map[string]string{
		"enabled":         "Automatic",
		"enabled-runtime": "Automatic",
		"disabled":        "Disabled",
		"masked":          "Masked",
		"masked-runtime":  "Masked",
		"masked\n":        "Masked",
		"static":          "Manual",
		"indirect":        "Manual",
		"generated":       "Manual",
		"":                "Manual",
	}
	for state, want := range tests {
		if got := systemdStartupType(state); got != want {
			t.Errorf("systemdStartupType(%q) = %q, want %q", state, got, want)
		}
	}
}

func TestParseSystemctlListUnits(t *testing.T) {
	out := "brzlab-inst@a\\x2db.service loaded active running Breeze lab instance a\\x2db\n" +
		"brzlab-oneshot.service      loaded active exited  Breeze lab one-shot\n" +
		"brzlab-masked.service       masked active running brzlab-masked.service\n" +
		"ghost.service               not-found inactive dead ghost.service\n"
	rows, err := parseSystemctlListUnits(out)
	if err != nil {
		t.Fatal(err)
	}
	want := []systemdUnitRow{
		{`brzlab-inst@a\x2db.service`, "loaded", "active", "running"},
		{"brzlab-oneshot.service", "loaded", "active", "exited"},
		{"brzlab-masked.service", "masked", "active", "running"},
		{"ghost.service", "not-found", "inactive", "dead"},
	}
	if len(rows) != len(want) {
		t.Fatalf("got %d rows, want %d: %+v", len(rows), len(want), rows)
	}
	for i := range want {
		if rows[i] != want[i] {
			t.Errorf("row %d = %+v, want %+v", i, rows[i], want[i])
		}
	}
}

// systemctl prints a legend and a count after the rows unless --no-legend is
// given; neither is a unit.
func TestParseSystemctlListUnitsIgnoresLegend(t *testing.T) {
	out := "UNIT LOAD ACTIVE SUB DESCRIPTION\n" +
		"ssh.service loaded active running OpenBSD Secure Shell server\n" +
		"\n" +
		"LOAD   = Reflects whether the unit definition was properly loaded.\n" +
		"ACTIVE = The high-level unit activation state, i.e. generalization of SUB.\n" +
		"SUB    = The low-level unit activation state, values depend on unit type.\n" +
		"175 loaded units listed.\n" +
		"To show all installed unit files use 'systemctl list-unit-files'.\n"
	rows, err := parseSystemctlListUnits(out)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].Unit != "ssh.service" {
		t.Errorf("rows = %+v, want only ssh.service", rows)
	}
	files, err := parseSystemctlListUnitFiles("UNIT FILE STATE PRESET\nssh.service enabled enabled\n\n247 unit files listed.\n")
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files["ssh.service"] != "enabled" {
		t.Errorf("unit files = %v, want only ssh.service", files)
	}
}

func TestParseLaunchctlPrintDisabled(t *testing.T) {
	got := parseLaunchctlPrintDisabled("\tdisabled services = {\n\t\t\"com.apple.screensharing\" => enabled\n\t\t\"com.breezelab.off\" => disabled\n\t\t\"com.example.legacy\" => true\n\t\t\"com.example.on\" => false\n\t}\n")
	want := map[string]bool{"com.apple.screensharing": false, "com.breezelab.off": true, "com.example.legacy": true, "com.example.on": false}
	if len(got) != len(want) {
		t.Fatalf("overrides = %v, want %v", got, want)
	}
	for label, disabled := range want {
		if v, ok := got[label]; !ok || v != disabled {
			t.Errorf("override %s = %v (present %v), want %v", label, v, ok, disabled)
		}
	}
}

// A unit whose name starts with "UNIT" is a unit, not the header.
func TestParseSystemctlListUnitsKeepsUnitPrefixedNames(t *testing.T) {
	rows, err := parseSystemctlListUnits("UNIT-monitor.service loaded active running Monitor\n")
	if err != nil || len(rows) != 1 || rows[0].Unit != "UNIT-monitor.service" {
		t.Errorf("rows = %+v, %v", rows, err)
	}
}

// systemd before v250 lists an alias with its target's state, not "alias";
// `systemctl show -p Id` names the unit it resolves to.
func TestResolveSystemdIDs(t *testing.T) {
	ids := resolveSystemdIDs([]string{"a.service", "sshd.service", "c.service"}, "Id=a.service\n\nId=ssh.service\n\nId=c.service\n")
	want := map[string]string{"a.service": "a.service", "sshd.service": "ssh.service", "c.service": "c.service"}
	if len(ids) != len(want) {
		t.Fatalf("ids = %v", ids)
	}
	for k, v := range want {
		if ids[k] != v {
			t.Errorf("ids[%s] = %q, want %q", k, ids[k], v)
		}
	}
	// Output that does not line up with the request is not trusted.
	if ids := resolveSystemdIDs([]string{"a.service", "b.service"}, "Id=a.service\n"); ids != nil {
		t.Errorf("mismatched output resolved to %v", ids)
	}
}

func TestBuildSystemdServicesSkipsOldStyleAliases(t *testing.T) {
	rows := []systemdUnitRow{{"ssh.service", "loaded", "active", "running"}}
	files := map[string]string{"ssh.service": "enabled", "sshd.service": "enabled", "idle.service": "disabled"}
	ids := map[string]string{"sshd.service": "ssh.service", "idle.service": "idle.service"}
	got := buildSystemdServices(rows, files, ids, func(string) string { return "Manual" })
	names := make([]string, 0, len(got))
	for _, s := range got {
		names = append(names, s.Name)
	}
	if strings.Join(names, ",") != "ssh,idle" {
		t.Errorf("services = %v, want ssh,idle (sshd is ssh)", names)
	}
}

func TestBuildSystemdServicesListsInstalledUnits(t *testing.T) {
	rows := []systemdUnitRow{
		{"brzlab-svc.service", "loaded", "active", "running"},
		{`brzlab-inst@a\x2db.service`, "loaded", "active", "running"},
		{"brzlab-masked.service", "masked", "active", "running"},
	}
	files, err := parseSystemctlListUnitFiles(
		"brzlab-svc.service          enabled  enabled\n" +
			"brzlab-inst@.service        static   -\n" +
			"brzlab-masked.service       masked   enabled\n" +
			"brzlab-neverloaded.service  disabled enabled\n" +
			"brzlab-masked2.service      masked   enabled\n" +
			"dbus-org.example.service    alias    -\n" +
			"brzlab-static.service       static   -\n")
	if err != nil {
		t.Fatal(err)
	}

	var fallback []string
	got := buildSystemdServices(rows, files, nil, func(unit string) string {
		fallback = append(fallback, unit)
		return "Manual"
	})

	want := map[string]ServiceInfo{
		"brzlab-svc":         {Name: "brzlab-svc", DisplayName: "brzlab-svc", Status: "Running", StartupType: "Automatic"},
		`brzlab-inst@a\x2db`: {Name: `brzlab-inst@a\x2db`, DisplayName: `brzlab-inst@a\x2db`, Status: "Running", StartupType: "Manual"},
		"brzlab-masked":      {Name: "brzlab-masked", DisplayName: "brzlab-masked", Status: "Running", StartupType: "Masked"},
		// Installed but not loaded: systemd's list-units never shows these,
		// including a disabled unit right after it is stopped.
		"brzlab-neverloaded": {Name: "brzlab-neverloaded", DisplayName: "brzlab-neverloaded", Status: "Stopped", StartupType: "Disabled"},
		"brzlab-masked2":     {Name: "brzlab-masked2", DisplayName: "brzlab-masked2", Status: "Stopped", StartupType: "Masked"},
		"brzlab-static":      {Name: "brzlab-static", DisplayName: "brzlab-static", Status: "Stopped", StartupType: "Manual"},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d services, want %d (templates and aliases are not services): %+v", len(got), len(want), got)
	}
	for _, svc := range got {
		w, ok := want[svc.Name]
		if !ok {
			t.Errorf("unexpected service %+v", svc)
			continue
		}
		if svc != w {
			t.Errorf("service %s = %+v, want %+v", svc.Name, svc, w)
		}
	}
	// Only the instance unit has no unit-file row of its own.
	if len(fallback) != 1 || fallback[0] != `brzlab-inst@a\x2db.service` {
		t.Errorf("per-unit startup lookups = %v, want only the instance unit", fallback)
	}
}

func TestValidateServiceNameSystemdEscapes(t *testing.T) {
	for _, name := range []string{`brzlab-inst@a\x2db`, `systemd-fsck@dev-disk-by\x2duuid-0A1B`, `getty@tty1`} {
		if got, err := validateServiceName(name); err != nil || got != name {
			t.Errorf("validateServiceName(%q) = %q, %v; want accepted", name, got, err)
		}
	}
	for _, name := range []string{`a\b`, `a\x2`, `a\xZZ`, `a\`, `a\\x2d`, `a\x2d\..`} {
		if got, err := validateServiceName(name); err == nil {
			t.Errorf("validateServiceName(%q) = %q, want error", name, got)
		}
	}
}

const launchctlPrintKeepAlive = `system/com.breezelab.keepalive = {
	active count = 1
	path = /Library/LaunchDaemons/com.breezelab.keepalive.plist
	type = LaunchDaemon
	state = running

	program = /bin/sleep
	arguments = {
		/bin/sleep
		86400
	}

	endpoints = {
		"com.example.x" = {
			path = /nested/should/not/win
			properties = keepalive
		}
	}

	properties = keepalive | runatload | inferred program
}
`

func TestParseLaunchctlPrint(t *testing.T) {
	job := parseLaunchctlPrint(launchctlPrintKeepAlive)
	if job.Path != "/Library/LaunchDaemons/com.breezelab.keepalive.plist" || !job.KeepAlive || !job.Running {
		t.Errorf("keepalive job = %+v", job)
	}
	plain := parseLaunchctlPrint("system/x = {\n\tpath = /Library/LaunchDaemons/x.plist\n\tproperties = runatload | inferred program\n}\n")
	if plain.KeepAlive || plain.Path != "/Library/LaunchDaemons/x.plist" {
		t.Errorf("plain job = %+v", plain)
	}
}

func TestParseDaemonPlistJSON(t *testing.T) {
	tests := []struct {
		name string
		json string
		want daemonPlist
	}{
		{"plain", `{"Label":"com.x","RunAtLoad":true}`, daemonPlist{Label: "com.x", Path: "/p", RunAtLoad: true}},
		{"keepalive true", `{"Label":"com.x","KeepAlive":true}`, daemonPlist{Label: "com.x", Path: "/p", KeepAlive: true}},
		{"keepalive false", `{"Label":"com.x","KeepAlive":false}`, daemonPlist{Label: "com.x", Path: "/p"}},
		// A conditional KeepAlive (SuccessfulExit, PathState, ...) relaunches
		// after a signal too; launchctl print does not always say keepalive.
		{"keepalive conditions", `{"Label":"com.x","KeepAlive":{"SuccessfulExit":false}}`, daemonPlist{Label: "com.x", Path: "/p", KeepAlive: true}},
		{"keepalive empty dict", `{"Label":"com.x","KeepAlive":{}}`, daemonPlist{Label: "com.x", Path: "/p"}},
		{"disabled by default", `{"Label":"com.x","Disabled":true}`, daemonPlist{Label: "com.x", Path: "/p", Disabled: true}},
	}
	for _, tt := range tests {
		got, err := parseDaemonPlistJSON("/p", []byte(tt.json))
		if err != nil || got != tt.want {
			t.Errorf("%s: got %+v, %v; want %+v", tt.name, got, err, tt.want)
		}
	}
	if _, err := parseDaemonPlistJSON("/p", []byte(`{"RunAtLoad":true}`)); err == nil {
		t.Errorf("a plist without a Label must be an error")
	}
}

func TestLaunchdStopPlan(t *testing.T) {
	installed := &daemonPlist{Label: "x", Path: "/Library/LaunchDaemons/x.plist"}
	installedKeepAlive := &daemonPlist{Label: "x", Path: "/Library/LaunchDaemons/x.plist", KeepAlive: true}
	tests := []struct {
		name  string
		job   launchdJob
		plist *daemonPlist
		want  launchdStopAction
	}{
		{"no keepalive: signal it", launchdJob{Path: "/Library/LaunchDaemons/x.plist"}, installed, launchdStopKill},
		// launchd relaunches a KeepAlive job after a signal; only bootout stops it,
		// and Start bootstraps it again from its plist in /Library/LaunchDaemons.
		{"keepalive with its plist installed: boot out", launchdJob{Path: "/Library/LaunchDaemons/x.plist", KeepAlive: true}, installed, launchdStopBootout},
		{"conditional keepalive from the plist: boot out", launchdJob{Path: "/Library/LaunchDaemons/x.plist"}, installedKeepAlive, launchdStopBootout},
		{"keepalive elsewhere: refuse", launchdJob{Path: "/System/Library/LaunchDaemons/com.apple.syslogd.plist", KeepAlive: true}, nil, launchdStopRefuse},
		// The plist was deleted (or now carries another label) after the job
		// loaded: booting it out would leave nothing for Start to load.
		{"keepalive, plist gone: refuse", launchdJob{Path: "/Library/LaunchDaemons/x.plist", KeepAlive: true}, nil, launchdStopRefuse},
		{"keepalive, label now in another plist: refuse", launchdJob{Path: "/Library/LaunchDaemons/x.plist", KeepAlive: true}, &daemonPlist{Label: "x", Path: "/Library/LaunchDaemons/y.plist"}, launchdStopRefuse},
		{"keepalive with no path: refuse", launchdJob{KeepAlive: true}, nil, launchdStopRefuse},
	}
	for _, tt := range tests {
		if got := launchdStopPlan(tt.job, tt.plist); got != tt.want {
			t.Errorf("%s: launchdStopPlan(%+v, %+v) = %v, want %v", tt.name, tt.job, tt.plist, got, tt.want)
		}
	}
}

func TestLaunchdUnloadedDaemons(t *testing.T) {
	listed := []ServiceInfo{{Name: "com.breezelab.svc", Status: "Running"}}
	plists := map[string]daemonPlist{
		"com.breezelab.svc":       {Label: "com.breezelab.svc", Path: "/Library/LaunchDaemons/com.breezelab.svc.plist"},
		"com.breezelab.notloaded": {Label: "com.breezelab.notloaded", Path: "/Library/LaunchDaemons/com.breezelab.notloaded.plist"},
		"com.breezelab.off":       {Label: "com.breezelab.off", Path: "/Library/LaunchDaemons/off.plist"},
		"com.breezelab.default":   {Label: "com.breezelab.default", Path: "/Library/LaunchDaemons/default.plist", Disabled: true},
		"com.breezelab.reenabled": {Label: "com.breezelab.reenabled", Path: "/Library/LaunchDaemons/re.plist", Disabled: true},
	}
	// print-disabled overrides win over the plist's own Disabled key.
	overrides := map[string]bool{"com.breezelab.off": true, "com.breezelab.reenabled": false}
	got := launchdUnloadedDaemons(listed, plists, overrides)
	// No Path: the plist is the job's configuration, not its executable.
	want := []ServiceInfo{
		{Name: "com.breezelab.default", DisplayName: "com.breezelab.default", Status: "Stopped", StartupType: "Disabled"},
		{Name: "com.breezelab.notloaded", DisplayName: "com.breezelab.notloaded", Status: "Stopped", StartupType: "Automatic"},
		{Name: "com.breezelab.off", DisplayName: "com.breezelab.off", Status: "Stopped", StartupType: "Disabled"},
		{Name: "com.breezelab.reenabled", DisplayName: "com.breezelab.reenabled", Status: "Stopped", StartupType: "Automatic"},
	}
	if len(got) != len(want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("[%d] = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestServiceCommandErrorCarriesToolOutput(t *testing.T) {
	exit := errors.New("exit status 1")
	err := serviceCommandError("restart", exit, []byte("Failed to restart brzlab-masked.service: Unit brzlab-masked.service is masked.\n"))
	if err == nil || err.Error() != "failed to restart service: Failed to restart brzlab-masked.service: Unit brzlab-masked.service is masked." {
		t.Errorf("err = %v", err)
	}
	if !errors.Is(err, exit) {
		t.Errorf("error does not wrap the exit error")
	}
	if err := serviceCommandError("stop", exit, nil); err == nil || err.Error() != "failed to stop service: exit status 1" {
		t.Errorf("no output: err = %v", err)
	}
	long := serviceCommandError("start", exit, []byte(strings.Repeat("x", 2000)))
	if len(long.Error()) > 600 {
		t.Errorf("tool output not bounded: %d bytes", len(long.Error()))
	}
}

// --plain drops the "●" marker systemd puts before failed units; if a
// version still prints it, the failed unit (the one a technician wants) must
// not vanish. Older systemd prints list-unit-files without a PRESET column.
func TestParseSystemctlOutputVariants(t *testing.T) {
	rows, err := parseSystemctlListUnits("● nginx.service loaded failed failed A web server\n")
	if err != nil || len(rows) != 1 || rows[0] != (systemdUnitRow{"nginx.service", "loaded", "failed", "failed"}) {
		t.Errorf("bulleted row = %+v, %v", rows, err)
	}
	files, err := parseSystemctlListUnitFiles("cron.service enabled\nfoo.service disabled\n")
	if err != nil || files["cron.service"] != "enabled" || files["foo.service"] != "disabled" {
		t.Errorf("no-PRESET files = %v, %v", files, err)
	}
}

// A unit that something references but that has no unit file is listed by
// list-units as not-found; while inactive it cannot be started, so it is not
// a service to offer. One still running (its file deleted) stays listed.
func TestBuildSystemdServicesSkipsInactiveNotFound(t *testing.T) {
	rows := []systemdUnitRow{
		{"ghost.service", "not-found", "inactive", "dead"},
		{"orphan.service", "not-found", "active", "running"},
	}
	got := buildSystemdServices(rows, nil, nil, func(string) string { return "Manual" })
	if len(got) != 1 || got[0].Name != "orphan" || got[0].Status != "Running" {
		t.Errorf("services = %+v, want only the running orphan", got)
	}
}

// Starting these services reboots, powers off, suspends or drops the device
// to a rescue or debug shell. They pass the unit-type guard (they are
// .service units), and listing installed units would offer Start on them.
func TestSystemStateServicesAreRefusedAndHidden(t *testing.T) {
	for _, name := range []string{"systemd-reboot", "systemd-poweroff.service", "systemd-halt", "systemd-kexec", "systemd-soft-reboot", "systemd-suspend", "systemd-hibernate", "systemd-hybrid-sleep", "systemd-suspend-then-hibernate", "rescue", "emergency.service", "debug-shell"} {
		if !isSystemStateService(name) {
			t.Errorf("isSystemStateService(%q) = false", name)
		}
	}
	for _, name := range []string{"ssh", "systemd-journald", "systemd-rebootish", "my-reboot"} {
		if isSystemStateService(name) {
			t.Errorf("isSystemStateService(%q) = true", name)
		}
	}
	got := unloadedSystemdUnits(nil, map[string]string{"systemd-reboot.service": "static", "rescue.service": "static", "idle.service": "disabled"})
	if strings.Join(got, ",") != "idle.service" {
		t.Errorf("unloaded = %v, want only idle.service", got)
	}
	// Targets reference several of them, so systemd keeps them loaded
	// (inactive) and list-units shows them: they must be hidden there too.
	rows := []systemdUnitRow{
		{"rescue.service", "loaded", "inactive", "dead"},
		{"systemd-suspend.service", "loaded", "inactive", "dead"},
		{"ssh.service", "loaded", "active", "running"},
	}
	services := buildSystemdServices(rows, nil, nil, func(string) string { return "Manual" })
	if len(services) != 1 || services[0].Name != "ssh" {
		t.Errorf("loaded services = %+v, want only ssh", services)
	}
}

// A plist read only for its Label (plutil cannot turn plists with <date> or
// <data> into JSON) says nothing about KeepAlive: Stop boots the job out,
// which stops it either way, rather than signal a job launchd may relaunch.
func TestLaunchdStopPlanPartialPlist(t *testing.T) {
	partial := &daemonPlist{Label: "x", Path: "/Library/LaunchDaemons/x.plist", Partial: true}
	if got := launchdStopPlan(launchdJob{Path: "/Library/LaunchDaemons/x.plist"}, partial); got != launchdStopBootout {
		t.Errorf("partial plist: plan = %v, want bootout", got)
	}
}

func TestLaunchdStartKickstartAfterBootstrap(t *testing.T) {
	tests := []struct {
		name    string
		plist   daemonPlist
		running bool
		want    bool
	}{
		{"on-demand, idle", daemonPlist{}, false, true},
		// bootstrap already ran a RunAtLoad job; a quick one that exited
		// would run twice.
		{"runatload, exited", daemonPlist{RunAtLoad: true}, false, false},
		// KeepAlive launched it at load; kickstarting a running job can fail.
		{"keepalive, running", daemonPlist{KeepAlive: true}, true, false},
		{"partial plist, idle", daemonPlist{Partial: true}, false, true},
		{"partial plist, running", daemonPlist{Partial: true}, true, false},
	}
	for _, tt := range tests {
		if got := launchdStartNeedsKickstart(tt.plist, tt.running); got != tt.want {
			t.Errorf("%s: launchdStartNeedsKickstart = %v, want %v", tt.name, got, tt.want)
		}
	}
}

func TestLaunchdDaemonDisabled(t *testing.T) {
	if !launchdDaemonDisabled(daemonPlist{Label: "a", Disabled: true}, nil) {
		t.Errorf("plist Disabled key ignored")
	}
	if launchdDaemonDisabled(daemonPlist{Label: "a", Disabled: true}, map[string]bool{"a": false}) {
		t.Errorf("enabled override ignored")
	}
	if !launchdDaemonDisabled(daemonPlist{Label: "a"}, map[string]bool{"a": true}) {
		t.Errorf("disabled override ignored")
	}
}

// Stop on the Breeze watchdog launchd job used to be undone by launchd at
// once; now that Stop boots KeepAlive jobs out, it is refused instead so the
// watchdog keeps watching. Linux and Windows refuse it too (#13428): a stopped
// watchdog cannot restart a hung agent. Each platform matches only its own name.
func TestStopProtectedService(t *testing.T) {
	tests := []struct {
		goos, name string
		refused    bool
	}{
		{"darwin", "com.breeze.watchdog", true},
		{"darwin", "COM.BREEZE.WATCHDOG", true},
		{"darwin", "com.breezelab.keepalive", false},
		{"darwin", "breeze-watchdog", false},
		{"darwin", "BreezeWatchdog", false},
		{"linux", "breeze-watchdog", true},
		{"linux", "breeze-watchdog.service", true},
		{"linux", "Breeze-Watchdog.SERVICE", true},
		{"linux", "breeze-watchdog-helper.service", false},
		{"linux", "breeze-watchdog.socket", false},
		{"linux", "breeze-watchdog.service.d", false},
		{"linux", "com.breeze.watchdog", false},
		{"linux", "BreezeWatchdog", false},
		{"windows", "BreezeWatchdog", true},
		{"windows", "breezewatchdog", true},
		{"windows", "BreezeWatchdogSvc", false},
		{"windows", "breeze-watchdog", false},
		{"windows", "breeze-watchdog.service", false},
		{"windows", "com.breeze.watchdog", false},
		{"freebsd", "breeze-watchdog", false},
	}
	for _, tt := range tests {
		err := stopProtectedService(tt.goos, tt.name)
		if (err != nil) != tt.refused {
			t.Errorf("stopProtectedService(%s, %s) = %v, want refused=%v", tt.goos, tt.name, err, tt.refused)
		}
		if err != nil && !strings.Contains(err.Error(), "watchdog") {
			t.Errorf("refusal does not say why: %v", err)
		}
		if err != nil && errorCodeOf(err) != wire.ErrCodeProtectedService {
			t.Errorf("refusal code = %q, want %q (#13646)", errorCodeOf(err), wire.ErrCodeProtectedService)
		}
	}
}

// Only "no such job" means not loaded; any other print failure is an error,
// not a reason to treat a loaded job as absent.
func TestLaunchctlPrintNotFound(t *testing.T) {
	if !launchctlPrintNotFound("Bad request.\nCould not find service \"com.x\" in domain for system\n") {
		t.Errorf("not-found output not recognised")
	}
	if launchctlPrintNotFound("Operation not permitted") {
		t.Errorf("permission failure taken for not-found")
	}
}
