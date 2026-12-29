package helper

import (
	"os"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func readSessionConfig(t *testing.T, path string) Config {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var cfg Config
	if err := yaml.Unmarshal(data, &cfg); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	return cfg
}

// #13016: a policy's Assist settings reach helper_config.yaml, and a later
// change rewrites the file.
func TestApply_PolicySettingsReachHelperConfig(t *testing.T) {
	mgr, dir := brandingHarness(t, "1")

	mgr.Apply(&Settings{Enabled: true, ShowOpenPortal: true, ShowDeviceInfo: false, ShowRequestSupport: true, PortalUrl: "https://portal.example.test"})
	cfg := readSessionConfig(t, sessionPath(dir, "1"))
	if cfg.ShowDeviceInfo {
		t.Fatal("show_device_info: want false from policy")
	}
	if cfg.PortalUrl != "https://portal.example.test" {
		t.Fatalf("portal_url = %q", cfg.PortalUrl)
	}

	mgr.Apply(&Settings{Enabled: true, ShowOpenPortal: true, ShowDeviceInfo: true, ShowRequestSupport: true, PortalUrl: "https://other.example.test"})
	cfg = readSessionConfig(t, sessionPath(dir, "1"))
	if !cfg.ShowDeviceInfo || cfg.PortalUrl != "https://other.example.test" {
		t.Fatalf("changed policy not written: %+v", cfg)
	}
	raw, _ := os.ReadFile(sessionPath(dir, "1"))
	if !strings.Contains(string(raw), "show_device_info: true") {
		t.Fatalf("yaml key missing: %s", raw)
	}
}
