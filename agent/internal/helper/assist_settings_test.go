package helper

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

func boolRef(b bool) *bool { return &b }

func TestSettingsToConfig_CarriesAssistFields(t *testing.T) {
	links := []CustomLink{{Label: "Status", URL: "https://status.example.test"}}
	cfg := settingsToConfig(&Settings{
		Enabled:          true,
		AssistantEnabled: boolRef(false),
		FirstTab:         "requests",
		FirstRunNotice:   true,
		CustomLinks:      links,
	})
	if cfg.AssistantEnabled == nil || *cfg.AssistantEnabled {
		t.Fatalf("assistant_enabled = %v, want false", cfg.AssistantEnabled)
	}
	if cfg.FirstTab != "requests" || !cfg.FirstRunNotice || !reflect.DeepEqual(cfg.CustomLinks, links) {
		t.Fatalf("assist fields lost: %+v", cfg)
	}
}

// A server that predates the fields sends none of them: the YAML carries none
// either, so it is byte-identical to before and Assist applies its defaults.
func TestSettingsToConfig_OmitsAssistFieldsAnOlderServerDidNotSend(t *testing.T) {
	cfg := settingsToConfig(&Settings{Enabled: true, ShowOpenPortal: true})
	if cfg.AssistantEnabled != nil || cfg.FirstTab != "" || cfg.FirstRunNotice || cfg.CustomLinks != nil {
		t.Fatalf("unexpected assist fields: %+v", cfg)
	}
}

func TestSettingsToConfig_DropsValuesAssistMustNotReceive(t *testing.T) {
	var many []CustomLink
	for i := 0; i < 10; i++ {
		many = append(many, CustomLink{Label: "L", URL: "https://example.test/"})
	}
	cfg := settingsToConfig(&Settings{
		FirstTab: "files",
		CustomLinks: append([]CustomLink{
			{Label: "Bad", URL: "javascript:alert(1)"},
			{Label: "Old", URL: "http://example.test"},
			{Label: "", URL: "https://example.test"},
			{Label: strings.Repeat("x", 41), URL: "https://example.test"},
		}, many...),
	})
	if cfg.FirstTab != "" {
		t.Fatalf("first_tab = %q, want omitted", cfg.FirstTab)
	}
	if len(cfg.CustomLinks) != MaxCustomLinks {
		t.Fatalf("custom_links = %d, want %d valid https links", len(cfg.CustomLinks), MaxCustomLinks)
	}
	for _, l := range cfg.CustomLinks {
		if !strings.HasPrefix(l.URL, "https://") {
			t.Fatalf("unsafe link kept: %+v", l)
		}
	}
}

// A change to an Assist field alone rewrites helper_config.yaml.
func TestApply_AssistFieldChangeRewritesConfig(t *testing.T) {
	mgr, dir := brandingHarness(t, "1")
	mgr.Apply(&Settings{Enabled: true, AssistantEnabled: boolRef(true), FirstTab: "home"})
	mgr.Apply(&Settings{Enabled: true, AssistantEnabled: boolRef(false), FirstTab: "computer", FirstRunNotice: true,
		CustomLinks: []CustomLink{{Label: "Status", URL: "https://status.example.test"}}})
	raw, err := os.ReadFile(sessionPath(dir, "1"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"assistant_enabled: false", "first_tab: computer", "first_run_notice: true", "custom_links:", "url: https://status.example.test", "label: Status"} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("missing %q in:\n%s", want, raw)
		}
	}
}
