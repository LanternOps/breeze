//go:build windows

package installer

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// These tests run the real scripts/enroll-agent.vbs under cscript.exe, with a
// stand-in for the MSI Session object, and a copy of this test binary as the
// "agent" so every start is recorded. They run in the Windows CI job (step
// "Run Windows MSI enrollment script tests (must not skip)").

const recordEnv = "BREEZE_ENROLL_SCRIPT_RECORD"

type enrollRecord struct {
	Args   []string `json:"args"`
	Key    string   `json:"key"`
	Secret string   `json:"secret"`
}

// TestMain turns this binary into the recorder when the script starts it.
func TestMain(m *testing.M) {
	if out := os.Getenv(recordEnv); out != "" {
		rec := enrollRecord{
			Args:   os.Args[1:],
			Key:    os.Getenv("BREEZE_AGENT_ENROLLMENT_KEY"),
			Secret: os.Getenv("BREEZE_AGENT_ENROLLMENT_SECRET"),
		}
		b, _ := json.Marshal(rec)
		f, err := os.OpenFile(out, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			os.Exit(3)
		}
		_, _ = f.Write(append(b, '\n'))
		_ = f.Close()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type scriptRig struct {
	dir, agent, other, record, wsf string
}

func newScriptRig(t *testing.T) scriptRig {
	t.Helper()
	if _, err := exec.LookPath("cscript.exe"); err != nil {
		t.Fatalf("cscript.exe not found: %v", err)
	}
	dir := t.TempDir()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	r := scriptRig{
		dir:    dir,
		agent:  filepath.Join(dir, "Breeze", "breeze-agent.exe"),
		other:  filepath.Join(dir, "x.exe"),
		record: filepath.Join(dir, "record.jsonl"),
		wsf:    filepath.Join(dir, "harness.wsf"),
	}
	for _, p := range []string{r.agent, r.other} {
		copyFile(t, self, p)
	}
	script, err := filepath.Abs(enrollScriptPath)
	if err != nil {
		t.Fatal(err)
	}
	// JScript and VBScript blocks in one job share the global namespace, so
	// the JScript object below is the `Session` the VBScript reads. The data
	// comes from the environment so quotes and '|' reach it unchanged.
	harness := `<job><script language="JScript">
var Session = { Property: function (name) {
  if (name != "CustomActionData") { return ""; }
  return new ActiveXObject("WScript.Shell").Environment("Process")("BREEZE_TEST_CAD");
} };
</script>
<script language="VBScript" src="` + script + `"/></job>`
	if err := os.WriteFile(r.wsf, []byte(harness), 0o600); err != nil {
		t.Fatal(err)
	}
	return r
}

func copyFile(t *testing.T, src, dst string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		t.Fatal(err)
	}
	in, err := os.Open(src)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = in.Close() }()
	out, err := os.Create(dst)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, in); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
}

// run executes the script with data as its CustomActionData and returns the
// script's output and the recorded agent starts.
func (r scriptRig) run(t *testing.T, data string) (string, []enrollRecord) {
	t.Helper()
	_ = os.Remove(r.record)
	// Not //B: batch mode would also hide the script's error text.
	cmd := exec.Command("cscript.exe", "//NoLogo", r.wsf)
	// expandDirEnv lets a %NAME% program path expand to the real stand-in.
	cmd.Env = append(os.Environ(), "BREEZE_TEST_CAD="+data, recordEnv+"="+r.record, expandDirEnv+"=Breeze")
	out, _ := cmd.CombinedOutput()
	var recs []enrollRecord
	if b, err := os.ReadFile(r.record); err == nil {
		for line := range strings.SplitSeq(strings.TrimSpace(string(b)), "\n") {
			var rec enrollRecord
			if err := json.Unmarshal([]byte(line), &rec); err != nil {
				t.Fatalf("bad record %q: %v", line, err)
			}
			recs = append(recs, rec)
		}
	}
	return string(out), recs
}

// expandDirEnv names a variable the harness sets to "Breeze", the folder
// that holds the recording stand-in for the agent.
const expandDirEnv = "BREEZE_ENROLL_TEST_DIR"

func TestEnrollAgentScriptHonestRun(t *testing.T) {
	r := newScriptRig(t)
	key := strings.Repeat("0f", 32)
	for _, secret := range []string{"c2VjcmV0", ""} {
		out, recs := r.run(t, enrollData(r.agent, key, "https://rmm.example.com", secret))
		if len(recs) != 1 {
			t.Fatalf("secret %q: want exactly one agent start, got %d (output %q)", secret, len(recs), out)
		}
		got := recs[0]
		want := []string{"enroll", "--server", "https://rmm.example.com", "--quiet"}
		if strings.Join(got.Args, "\x00") != strings.Join(want, "\x00") {
			t.Errorf("secret %q: args = %q, want %q", secret, got.Args, want)
		}
		if got.Key != key || got.Secret != secret {
			t.Errorf("secret %q: environment key/secret = %q/%q", secret, got.Key, got.Secret)
		}
		for _, a := range got.Args {
			if strings.Contains(a, key) || (secret != "" && strings.Contains(a, secret)) {
				t.Errorf("key or secret reached the command line: %q", got.Args)
			}
		}
	}
	// '%' in the key or secret is passed through the environment unchanged.
	pctSecret := "a%PATH%b&^=c"
	out, recs := r.run(t, enrollData(r.agent, "k%PATH%k", "https://rmm.example.com", pctSecret))
	if len(recs) != 1 {
		t.Fatalf("percent in key and secret: want one agent start, got %d (output %q)", len(recs), out)
	}
	if recs[0].Key != "k%PATH%k" || recs[0].Secret != pctSecret {
		t.Errorf("percent in key and secret: environment key/secret = %q/%q, want them unchanged", recs[0].Key, recs[0].Secret)
	}
	// Port, path, query string, bracketed IPv6 host, host with no dot.
	for _, u := range honestServerURLForms {
		out, recs := r.run(t, enrollData(r.agent, key, u, ""))
		if len(recs) != 1 || len(recs[0].Args) != 4 || recs[0].Args[2] != u {
			t.Errorf("server URL %q: records %+v (output %q)", u, recs, out)
		}
	}
	// Trailing padding on the URL is trimmed, as the agent itself does.
	_, recs = r.run(t, enrollData(r.agent, key, "HTTP://10.0.0.5:3001/api   ", ""))
	if len(recs) != 1 || recs[0].Args[2] != "HTTP://10.0.0.5:3001/api" {
		t.Errorf("padded http URL: records %+v", recs)
	}
}

func TestEnrollAgentScriptRefusals(t *testing.T) {
	r := newScriptRig(t)
	key := strings.Repeat("0f", 32)
	pctAgent := filepath.Join(r.dir, "%"+expandDirEnv+"%", "breeze-agent.exe")
	for _, c := range enrollScriptRefusals(r.agent, r.other, pctAgent, key) {
		out, recs := r.run(t, c.data)
		if len(recs) != 0 {
			t.Errorf("%s: a program was started: %+v", c.name, recs)
		}
		// The error source and this case's own message. The harness path
		// in cscript's error line names this test, so matching only the
		// source would pass on any failure.
		if want := "EnrollAgent: " + c.message; !strings.Contains(out, want) {
			t.Errorf("%s: script output %q does not contain %q", c.name, out, want)
		}
		if strings.Contains(out, key) {
			t.Errorf("%s: the error output echoes the enrollment key", c.name)
		}
	}
}
