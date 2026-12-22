package installer

import (
	"html"
	"maps"
	"os"
	"regexp"
	"strings"
	"testing"
)

// The enrollment custom actions run the agent as LocalSystem with values the
// caller passes as MSI properties (SERVER_URL, ENROLLMENT_KEY,
// ENROLLMENT_SECRET, BOOTSTRAP_TOKEN). These tests pin three rules:
//
//  1. The program the EnrollAgent script starts is always the agent the
//     package installed: it is the FIRST field of the enrollment data, a
//     Windows path cannot contain '|', and the script requires exactly four
//     fields, so no property value can move another value into its place.
//  2. A '|' or a double quote in any of those properties, or a SERVER_URL
//     that is not an http(s) URL with a host, stops the install at
//     LaunchConditions, before any deferred action. The script checks again.
//  3. Neither enrollment action runs on a repair (REINSTALL set).

const enrollScriptPath = "scripts/enroll-agent.vbs"

func readEnrollScript(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(enrollScriptPath)
	if err != nil {
		t.Fatalf("read %s: %v", enrollScriptPath, err)
	}
	return string(b)
}

// setEnrollAgentValue returns the decoded Value of the immediate CA that
// formats the deferred EnrollAgent script's CustomActionData.
func setEnrollAgentValue(t *testing.T, wxs string) string {
	t.Helper()
	re := regexp.MustCompile(`(?s)<CustomAction\s+Id="Set_EnrollAgent"\s+Property="EnrollAgent"\s+Value="([^"]*)"\s*/>`)
	m := re.FindStringSubmatch(wxs)
	if m == nil {
		t.Fatal(`expected <CustomAction Id="Set_EnrollAgent" Property="EnrollAgent" Value="..." />`)
	}
	return html.UnescapeString(m[1])
}

// formatMsi substitutes [PROPERTY] references the way Windows Installer's
// MsiFormatRecord does for plain properties (no escaping of the inserted
// value), with [#filBreezeAgentExe] standing for the installed agent's path.
func formatMsi(tmpl string, props map[string]string) string {
	re := regexp.MustCompile(`\[([#A-Za-z_][A-Za-z0-9_.]*)\]`)
	return re.ReplaceAllStringFunc(tmpl, func(ref string) string {
		return props[ref[1:len(ref)-1]]
	})
}

const installedAgent = `C:\Program Files\Breeze\breeze-agent.exe`

func TestEnrollAgentDataLeadsWithTheInstalledProgram(t *testing.T) {
	v := setEnrollAgentValue(t, readWxs(t))
	fields := strings.Split(v, "|")
	if len(fields) != 4 {
		t.Fatalf("Set_EnrollAgent value %q: want exactly 4 '|'-separated fields, got %d", v, len(fields))
	}
	if fields[0] != "[#filBreezeAgentExe]" {
		t.Errorf("first field = %q, want [#filBreezeAgentExe]: the program must come first, where no property value can shift it", fields[0])
	}
	seen := map[string]bool{}
	for _, f := range fields[1:] {
		seen[f] = true
	}
	for _, want := range []string{"[ENROLLMENT_KEY]", "[SERVER_URL]", "[ENROLLMENT_SECRET]"} {
		if !seen[want] {
			t.Errorf("Set_EnrollAgent value %q lost %s", v, want)
		}
	}

	// A key that tries to supply its own program: the first field is still
	// the installed agent, and the data no longer has exactly four fields,
	// which the script refuses (TestEnrollScriptRequiresExactlyFourFields).
	data := formatMsi(v, map[string]string{
		"#filBreezeAgentExe": installedAgent,
		"ENROLLMENT_KEY":     `a|b|c|C:\x.exe`,
		"SERVER_URL":         "https://rmm.example.com",
		"ENROLLMENT_SECRET":  "s3cret",
	})
	got := strings.Split(data, "|")
	if got[0] != installedAgent {
		t.Errorf("first field with a crafted key = %q, want %q", got[0], installedAgent)
	}
	if len(got) == 4 {
		t.Errorf("crafted key still formats to exactly four fields: %q", data)
	}
	// The honest case formats to exactly four fields, secret included or not.
	for _, secret := range []string{"s3cret", ""} {
		honest := formatMsi(v, map[string]string{
			"#filBreezeAgentExe": installedAgent,
			"ENROLLMENT_KEY":     strings.Repeat("ab", 32),
			"SERVER_URL":         "https://rmm.example.com",
			"ENROLLMENT_SECRET":  secret,
		})
		if n := len(strings.Split(honest, "|")); n != 4 {
			t.Errorf("honest data %q has %d fields, want 4", honest, n)
		}
	}
}

// The deferred script cannot run here (VBScript is Windows-only; the
// Windows CI job runs it for real in enroll_vbs_windows_test.go), so this
// pins the shape that test depends on.
func TestEnrollScriptRequiresExactlyFourFields(t *testing.T) {
	s := readEnrollScript(t)
	for _, want := range []string{
		`UBound(parts) <> 3`,
		`agentExe = parts(0)`,
	} {
		if !strings.Contains(s, want) {
			t.Errorf("%s: missing %q", enrollScriptPath, want)
		}
	}
	if strings.Contains(s, "parts(3)") && strings.Contains(s, "agentExe = parts(3)") {
		t.Errorf("%s takes the program from the last field, where a property value can supply it", enrollScriptPath)
	}
	// The key and secret still reach the agent through its environment only.
	for _, want := range []string{
		`("BREEZE_AGENT_ENROLLMENT_KEY") = agentKey`,
		`("BREEZE_AGENT_ENROLLMENT_SECRET") = agentSecret`,
	} {
		if !strings.Contains(s, want) {
			t.Errorf("%s: missing %q", enrollScriptPath, want)
		}
	}
	cmdRe := regexp.MustCompile(`(?m)^\s*cmd = (.*)$`)
	m := cmdRe.FindStringSubmatch(s)
	if m == nil {
		t.Fatalf("%s: no `cmd = ...` command line", enrollScriptPath)
	}
	if strings.Contains(m[1], "agentKey") || strings.Contains(m[1], "agentSecret") {
		t.Errorf("%s puts the key or secret on the command line: %s", enrollScriptPath, m[1])
	}
	// The script repeats the installer's checks rather than trusting them.
	for _, want := range []string{"HasRefusedChar(", "IsHttpUrlWithHost("} {
		if !strings.Contains(s, want) {
			t.Errorf("%s: missing its own %s check", enrollScriptPath, strings.TrimSuffix(want, "("))
		}
	}
}

// enrollScriptRefusal is one input the EnrollAgent script must refuse
// without starting any program, and the exact message it must give.
type enrollScriptRefusal struct {
	name, data, message string
}

// The script's refusal messages, verbatim (see Refuse calls in the script).
const (
	refuseFieldCount = "enrollment data must have exactly four fields (program|key|server|secret); ENROLLMENT_KEY, SERVER_URL and ENROLLMENT_SECRET must not contain the '|' character"
	refuseProgram    = "enrollment data does not name the installed breeze-agent.exe"
	refuseEmptyKey   = "ENROLLMENT_KEY is empty"
	refuseKeyChar    = "ENROLLMENT_KEY must not contain a double quote or the '|' character"
	refuseSecretChar = "ENROLLMENT_SECRET must not contain a double quote or the '|' character"
	refuseURLExpand  = "SERVER_URL must not contain the '%' or '\\' character"
	refuseURL        = "SERVER_URL must be an http:// or https:// URL with a host, without spaces, double quotes or the '|' character"
	refuseCmdPercent = "the agent's command line must not contain the '%' character; check the install folder and SERVER_URL"
)

func enrollData(exe, key, server, secret string) string {
	return exe + "|" + key + "|" + server + "|" + secret
}

// enrollScriptRefusals lists the refusal cases. agent is the installed
// agent's path, other another program, pctAgent a path to the agent written
// with a %NAME% folder that expands to the agent's folder.
func enrollScriptRefusals(agent, other, pctAgent, key string) []enrollScriptRefusal {
	const url = "https://rmm.example.com"
	return []enrollScriptRefusal{
		// A key that supplies its own program: five fields, refused, and
		// neither the installed agent nor the other program is started.
		{"key carrying a program path", agent + "|a|b|c|" + other + "|" + url + "|s", refuseFieldCount},
		{"old field order with crafted key", "a|b|c|" + other, refuseProgram},
		{"pipe in server URL", enrollData(agent, key, url+"|x", ""), refuseFieldCount},
		{"pipe in secret", agent + "|" + key + "|" + url + "|s|x", refuseFieldCount},
		{"quote in key", enrollData(agent, key+`"`, url, ""), refuseKeyChar},
		{"quote in server URL", enrollData(agent, key, url+`" --force --config "C:/x.yaml`, ""), refuseURL},
		{"quote in secret", enrollData(agent, key, url, `s"x`), refuseSecretChar},
		{"ftp server URL", enrollData(agent, key, "ftp://rmm.example.com", ""), refuseURL},
		{"server URL without a host", enrollData(agent, key, "https:///api", ""), refuseURL},
		{"server URL with a space", enrollData(agent, key, url+" /x", ""), refuseURL},
		{"bare host", enrollData(agent, key, "rmm.example.com", ""), refuseURL},
		{"empty key", enrollData(agent, "", url, ""), refuseEmptyKey},
		{"program is not the agent", enrollData(other, key, url, ""), refuseProgram},
		{"relative program path", enrollData(`Breeze\breeze-agent.exe`, key, url, ""), refuseProgram},
		{"empty data", "", refuseFieldCount},
		// Run expands %NAME% after the checks: the URL would carry the key,
		// and the program path would name another file.
		{"percent in server URL", enrollData(agent, key, url+"/%BREEZE_AGENT_ENROLLMENT_KEY%", ""), refuseURLExpand},
		{"percent in program folder", enrollData(pctAgent, key, url, ""), refuseCmdPercent},
		{"trailing backslash in server URL", enrollData(agent, key, url+`\`, ""), refuseURLExpand},
		{"backslash in server URL path", enrollData(agent, key, url+`\api`, ""), refuseURLExpand},
	}
}

// Every message the Windows test expects from the script is one the script
// raises, word for word, so that test checks each case's own message.
func TestEnrollScriptRefusalMessagesMatchTheScript(t *testing.T) {
	s := readEnrollScript(t)
	seen := map[string]bool{}
	for _, c := range enrollScriptRefusals(installedAgent, `C:\x.exe`, `C:\%X%\breeze-agent.exe`, "k") {
		if seen[c.message] {
			continue
		}
		seen[c.message] = true
		if !strings.Contains(s, `Refuse "`+c.message+`"`) {
			t.Errorf("%s: the script raises no %q", c.name, c.message)
		}
	}
	if n := strings.Count(s, `Refuse "`); n != len(seen) {
		t.Errorf("the script has %d Refuse calls, the cases cover %d messages", n, len(seen))
	}
}

// launchAllowed reports whether every LaunchCondition passes for props, and
// the message of the first that fails.
func launchAllowed(t *testing.T, wxs string, props map[string]string) (bool, string) {
	t.Helper()
	all := propertyTableValues(wxs)
	// AppSearch / FindRelatedProducts results on a supported, clean machine.
	all["WINDOWS_CURRENT_MAJOR_VERSION"] = "#10"
	all["VersionNT64"] = "603"
	maps.Copy(all, props)
	for _, lc := range launchConditionsDecoded(t, wxs) {
		ok, err := evalMsiCondition(lc[0], all)
		if err != nil {
			t.Fatalf("launch condition %q: %v", lc[0], err)
		}
		if !ok {
			return false, lc[1]
		}
	}
	return true, ""
}

func honestEnrollProps() map[string]string {
	return map[string]string{
		"SERVER_URL":        "https://rmm.example.com",
		"ENROLLMENT_KEY":    strings.Repeat("0f", 32),
		"ENROLLMENT_SECRET": "c2VjcmV0LXZhbHVlLWZvci10ZXN0cw==",
	}
}

func TestLaunchConditionsAcceptHonestValues(t *testing.T) {
	wxs := readWxs(t)
	cases := map[string]map[string]string{
		"no properties (enroll later)": {},
		"key, server and secret":       honestEnrollProps(),
		"empty secret": func() map[string]string {
			p := honestEnrollProps()
			p["ENROLLMENT_SECRET"] = ""
			return p
		}(),
		"http server with port and path": func() map[string]string {
			p := honestEnrollProps()
			p["SERVER_URL"] = "http://10.0.0.5:3001/api"
			return p
		}(),
		"upper-case scheme, trailing padding": func() map[string]string {
			p := honestEnrollProps()
			p["SERVER_URL"] = "HTTPS://RMM.EXAMPLE.COM   "
			return p
		}(),
		// SERVER_URL without ENROLLMENT_KEY is refused by the older
		// "provided together" condition, so a token arrives on its own.
		"bootstrap token": {"BOOTSTRAP_TOKEN": "AbC123xyz"},
		// The key and secret reach the agent through its environment, never
		// a command line, so '%' and shell symbols in them are accepted.
		"key and secret with percent and symbols": func() map[string]string {
			p := honestEnrollProps()
			p["ENROLLMENT_KEY"] = "k%PATH%k"
			p["ENROLLMENT_SECRET"] = "a%PATH%b&^=+/ c"
			return p
		}(),
	}
	for name, props := range cases {
		if ok, msg := launchAllowed(t, wxs, props); !ok {
			t.Errorf("%s: refused with %q", name, msg)
		}
	}
}

func TestLaunchConditionsRefuseSeparatorAndQuote(t *testing.T) {
	wxs := readWxs(t)
	for _, prop := range []string{"SERVER_URL", "ENROLLMENT_KEY", "ENROLLMENT_SECRET", "BOOTSTRAP_TOKEN"} {
		for _, bad := range []string{"|", `"`} {
			props := honestEnrollProps()
			if prop == "BOOTSTRAP_TOKEN" {
				props = map[string]string{"BOOTSTRAP_TOKEN": "AbC123xyz"}
			}
			props[prop] = props[prop] + bad + "x"
			ok, msg := launchAllowed(t, wxs, props)
			if ok {
				t.Errorf("%s containing %q: install was allowed", prop, bad)
				continue
			}
			if !strings.Contains(msg, prop) {
				t.Errorf("%s containing %q: message %q does not name the property", prop, bad, msg)
			}
		}
	}
	// The motivating shape: a key that carries its own program path.
	props := honestEnrollProps()
	props["ENROLLMENT_KEY"] = `a|b|c|C:\x.exe`
	if ok, _ := launchAllowed(t, wxs, props); ok {
		t.Error(`ENROLLMENT_KEY "a|b|c|C:\x.exe": install was allowed`)
	}
	// A quote that would add arguments to the enroll command line.
	props = honestEnrollProps()
	props["SERVER_URL"] = `https://rmm.example.com" --force --config "C:\Users\Public\a.yaml`
	if ok, _ := launchAllowed(t, wxs, props); ok {
		t.Error("SERVER_URL with an embedded quote: install was allowed")
	}
}

func TestLaunchConditionsRefuseNonHttpServerURL(t *testing.T) {
	wxs := readWxs(t)
	for _, bad := range []string{
		"rmm.example.com",
		"ftp://rmm.example.com",
		"file:///C:/Users/Public/x",
		`\\server\share`,
		"https://",
		"http://",
		"https:///path",
		"javascript:alert(1)",
		" https://rmm.example.com",
	} {
		props := honestEnrollProps()
		props["SERVER_URL"] = bad
		ok, msg := launchAllowed(t, wxs, props)
		if ok {
			t.Errorf("SERVER_URL %q: install was allowed", bad)
			continue
		}
		if !strings.Contains(msg, "SERVER_URL") {
			t.Errorf("SERVER_URL %q: message %q does not name the property", bad, msg)
		}
	}
}

// The EnrollAgent script starts the agent with WScript.Shell.Run, which
// expands %NAME% references in its command line after every check has run,
// so a SERVER_URL holding '%' is refused (it could pull in another value,
// such as the key the script has just put in its own environment).
func TestLaunchConditionsRefusePercentInServerURL(t *testing.T) {
	wxs := readWxs(t)
	for _, bad := range []string{
		"https://rmm.example.com/%BREEZE_AGENT_ENROLLMENT_KEY%",
		"https://%COMPUTERNAME%.example.com",
		"https://rmm.example.com/a%20b",
		"https://rmm.example.com/%",
	} {
		props := honestEnrollProps()
		props["SERVER_URL"] = bad
		ok, msg := launchAllowed(t, wxs, props)
		if ok {
			t.Errorf("SERVER_URL %q: install was allowed", bad)
			continue
		}
		if !strings.Contains(msg, "SERVER_URL") || !strings.Contains(msg, "%") {
			t.Errorf("SERVER_URL %q: message %q does not name the property and the %% character", bad, msg)
		}
	}
}

// A SERVER_URL ending in a backslash escapes the closing quote around it on
// the agent's command line, so '\' is refused in SERVER_URL.
func TestLaunchConditionsRefuseBackslashInServerURL(t *testing.T) {
	wxs := readWxs(t)
	for _, bad := range []string{
		`https://rmm.example.com\`,
		`https://rmm.example.com\\`,
		`https://rmm.example.com/api\`,
		`https://rmm.example.com\api`,
	} {
		props := honestEnrollProps()
		props["SERVER_URL"] = bad
		ok, msg := launchAllowed(t, wxs, props)
		if ok {
			t.Errorf("SERVER_URL %q: install was allowed", bad)
			continue
		}
		if !strings.Contains(msg, "SERVER_URL") || !strings.Contains(msg, `\`) {
			t.Errorf("SERVER_URL %q: message %q does not name the property and the \\ character", bad, msg)
		}
	}
	s := readEnrollScript(t)
	if !strings.Contains(s, `InStr(serverUrl, "\") > 0`) {
		t.Errorf("%s: SERVER_URL is not checked for '\\'", enrollScriptPath)
	}
}

// The URL forms operators use keep passing every launch condition.
func TestLaunchConditionsAcceptHonestServerURLForms(t *testing.T) {
	wxs := readWxs(t)
	for _, good := range honestServerURLForms {
		props := honestEnrollProps()
		props["SERVER_URL"] = good
		if ok, msg := launchAllowed(t, wxs, props); !ok {
			t.Errorf("SERVER_URL %q: refused with %q", good, msg)
		}
	}
}

// honestServerURLForms are accepted by the launch conditions and by the
// script (enroll_vbs_windows_test.go runs them through the script).
var honestServerURLForms = []string{
	"https://rmm.example.com:8443",
	"https://rmm.example.com/breeze/api",
	"https://rmm.example.com/?tenant=a&region=b",
	"https://[fd00::5]:3001",
	"http://[2001:db8::1]/api",
	"http://breeze:3001",
	"http://breeze",
}

// The script refuses a '%' anywhere on the command line it hands to Run
// (the program path and SERVER_URL), after building it and before Run.
func TestEnrollScriptRefusesPercentOnCommandLine(t *testing.T) {
	s := readEnrollScript(t)
	build := strings.Index(s, "cmd = ")
	guard := strings.Index(s, `If InStr(cmd, "%") > 0 Then`)
	run := strings.Index(s, "shell.Run(cmd")
	if build < 0 || run < 0 {
		t.Fatalf("%s: no command line built and run", enrollScriptPath)
	}
	if guard < 0 || guard < build || guard > run {
		t.Errorf("%s: no '%%' check on the command line between building it and Run", enrollScriptPath)
	}
	if !strings.Contains(s, `InStr(serverUrl, "%") > 0`) {
		t.Errorf("%s: SERVER_URL is not checked for '%%' with its own message", enrollScriptPath)
	}
}

// An uninstall must never be blocked by stray property values.
func TestLaunchConditionsNeverBlockUninstall(t *testing.T) {
	wxs := readWxs(t)
	props := map[string]string{
		"Installed":         "00:00:00",
		"REMOVE":            "ALL",
		"SERVER_URL":        `ftp://x"|`,
		"ENROLLMENT_KEY":    `a|b"`,
		"ENROLLMENT_SECRET": `"|`,
		"BOOTSTRAP_TOKEN":   `"|`,
	}
	if ok, msg := launchAllowed(t, wxs, props); !ok {
		t.Errorf("uninstall refused with %q", msg)
	}
}

// The quote-character helper property must be private (mixed case): a public
// property could be overridden on the msiexec command line and switch the
// quote check off.
func TestQuoteCheckPropertyIsPrivate(t *testing.T) {
	wxs := readWxs(t)
	vals := propertyTableValues(wxs)
	found := ""
	for id, v := range vals {
		if v == `"` {
			found = id
		}
	}
	if found == "" {
		t.Fatal(`no <Property> whose value is a double quote; the launch conditions need one to test for '"'`)
	}
	if strings.ToUpper(found) == found {
		t.Errorf("property %q holding the quote character is public; make it mixed case so the command line cannot change it", found)
	}
}

// adminOnInstalled relies on AdminUser meaning "the account that started this
// run is an administrator or SYSTEM". Without MSIUSEREALADMINDETECTION=1,
// Windows Installer sets AdminUser to 1 for ANY account in a maintenance run
// of a product installed per machine ("MSI_LUA: Setting AdminUser property
// to 1 because the product is already installed managed and per-machine",
// seen in a verbose log of a standard user's `msiexec /i {ProductCode}` on
// Windows Server 2022). The flows table below assumes the real meaning, so
// the package must ask for it.
func TestAdminUserMeansARealAdministrator(t *testing.T) {
	wxs := readWxs(t)
	vals := propertyTableValues(wxs)
	if got, ok := vals["MSIUSEREALADMINDETECTION"]; !ok || got != "1" {
		t.Errorf(`<Property Id="MSIUSEREALADMINDETECTION" Value="1" /> missing (got %q, present=%v); without it AdminUser is 1 for a standard user on an installed product and %s does not stop that user`, got, ok, adminOnInstalled)
	}
}

// Each install flow, as Windows Installer presents it to the execute
// sequence, and whether the enrollment actions should run.
var enrollFlows = []struct {
	name  string
	props map[string]string
	want  bool
}{
	{"first install by an administrator or SYSTEM", map[string]string{"AdminUser": "1"}, true},
	{"first install by a standard user (with consent)", map[string]string{}, true},
	{"major upgrade", map[string]string{"AdminUser": "1", "WIX_UPGRADE_DETECTED": "{11111111-1111-1111-1111-111111111111}"}, true},
	{"major upgrade by a standard user", map[string]string{"WIX_UPGRADE_DETECTED": "{11111111-1111-1111-1111-111111111111}"}, true},
	{"same package run again by an administrator or SYSTEM (maintenance, no REINSTALL)", map[string]string{"Installed": "00:00:00", "AdminUser": "1"}, true},
	{"same package run again by a standard user (maintenance, no REINSTALL)", map[string]string{"Installed": "00:00:00"}, false},
	{"repair (msiexec /f, Apps repair, cached package /f)", map[string]string{"Installed": "00:00:00", "AdminUser": "1", "REINSTALL": "ALL", "REINSTALLMODE": "omus"}, false},
	{"repair of one feature", map[string]string{"Installed": "00:00:00", "AdminUser": "1", "REINSTALL": "MainFeature"}, false},
	{"repair by a standard user", map[string]string{"Installed": "00:00:00", "REINSTALL": "ALL"}, false},
	{"uninstall", map[string]string{"Installed": "00:00:00", "AdminUser": "1", "REMOVE": "ALL"}, false},
}

// adminOnInstalled is the clause that keeps a run on an already installed
// product from enrolling unless an administrator (or SYSTEM) started it.
const adminOnInstalled = "(NOT Installed OR AdminUser)"

// setPropertyConditions returns the Condition of each <SetProperty>, by Id.
func setPropertyConditions(wxs string) map[string]string {
	tagRe := regexp.MustCompile(`<SetProperty\s+Id="([^"]+)"[^>]*/>`)
	condRe := regexp.MustCompile(`\sCondition="([^"]*)"`)
	out := map[string]string{}
	for _, m := range tagRe.FindAllStringSubmatch(wxs, -1) {
		cond := ""
		if cm := condRe.FindStringSubmatch(m[0]); cm != nil {
			cond = cm[1]
		}
		out[m[1]] = cond
	}
	return out
}

// Every row that schedules an enrollment action, and the SetProperty that
// formats BootstrapEnroll's data, carries the administrator clause.
func TestEnrollmentActionsNeedAnAdministratorOnAnInstalledProduct(t *testing.T) {
	wxs := readWxs(t)
	conds := customConditions(t, wxs)
	for _, ca := range []string{"Set_EnrollAgent", "EnrollAgent", "BootstrapEnroll"} {
		if c := html.UnescapeString(conds[ca]); !strings.Contains(c, adminOnInstalled) {
			t.Errorf("<Custom Action=%q> condition %q lacks %s", ca, c, adminOnInstalled)
		}
	}
	sp := setPropertyConditions(wxs)
	if c, ok := sp["BootstrapEnroll"]; !ok {
		t.Error(`no <SetProperty Id="BootstrapEnroll">`)
	} else if c != conds["BootstrapEnroll"] {
		t.Errorf("SetProperty BootstrapEnroll condition %q, want the BootstrapEnroll action's %q", c, conds["BootstrapEnroll"])
	}
}

func TestEnrollmentActionsDoNotRunOnRepair(t *testing.T) {
	wxs := readWxs(t)
	conds := customConditions(t, wxs)
	check := func(ca string, enrollProps map[string]string) {
		t.Helper()
		raw, ok := conds[ca]
		if !ok {
			t.Fatalf("no <Custom Action=%q> scheduled", ca)
		}
		cond := html.UnescapeString(raw)
		for _, f := range enrollFlows {
			props := map[string]string{}
			maps.Copy(props, enrollProps)
			maps.Copy(props, f.props)
			got, err := evalMsiCondition(cond, props)
			if err != nil {
				t.Fatalf("%s condition %q: %v", ca, cond, err)
			}
			if got != f.want {
				t.Errorf("%s on %s: runs=%v, want %v (condition %q)", ca, f.name, got, f.want, cond)
			}
		}
	}
	for _, ca := range []string{"Set_EnrollAgent", "EnrollAgent"} {
		check(ca, honestEnrollProps())
	}
	check("BootstrapEnroll", map[string]string{"BOOTSTRAP_TOKEN": "AbC123xyz"})
	check("BootstrapEnroll", map[string]string{})
	if conds["Set_EnrollAgent"] != conds["EnrollAgent"] {
		t.Errorf("Set_EnrollAgent and EnrollAgent conditions differ: %q vs %q", conds["Set_EnrollAgent"], conds["EnrollAgent"])
	}
}
