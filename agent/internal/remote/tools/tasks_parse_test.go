package tools

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

// A task that ended with 0 (success) must reach the server as 0; only a task
// without a result has none.
func TestParseTSVTasksKeepsLastResult(t *testing.T) {
	b := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	line := func(result string) string {
		return strings.Join([]string{b("Job"), b(`\Job`), b(`\`), "ready", b("a"), b("d"), "2026-01-01T00:00:00Z", "", result, ""}, "\x1f")
	}
	for _, tc := range []struct{ result, want string }{
		{"0", `"lastResult":0`},
		{"267011", `"lastResult":267011`},
		{"2147942402", `"lastResult":2147942402`},
		{"", ""},
		{"n/a", ""},
	} {
		tasks := parseTSVTasks(line(tc.result) + "\r\n")
		if len(tasks) != 1 {
			t.Fatalf("result %q: got %d tasks", tc.result, len(tasks))
		}
		out, err := json.Marshal(tasks[0])
		if err != nil {
			t.Fatal(err)
		}
		if tc.want == "" {
			if strings.Contains(string(out), "lastResult") {
				t.Errorf("result %q: sent %s, want no lastResult", tc.result, out)
			}
			continue
		}
		if !strings.Contains(string(out), tc.want) {
			t.Errorf("result %q: sent %s, want %s", tc.result, out, tc.want)
		}
	}
}
