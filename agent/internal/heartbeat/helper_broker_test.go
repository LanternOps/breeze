package heartbeat

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
)

// #13075: a root Linux daemon on a desktop host is neither a "service" nor
// headless, so it never opened the helper socket unless user_helper_enabled
// was set by hand, and every runAs=user script failed.
func TestUserHelperBrokerReason(t *testing.T) {
	cases := []struct {
		name string
		goos string
		cfg  config.Config
		euid int
		want string
	}{
		{"linux root desktop", "linux", config.Config{}, 0, "linux-root-daemon"},
		{"linux non-root", "linux", config.Config{}, 1000, ""},
		{"linux support mode", "linux", config.Config{SupportMode: true}, 0, ""},
		{"darwin root without service", "darwin", config.Config{}, 0, ""},
		{"service", "darwin", config.Config{IsService: true}, 0, "system-service"},
		{"headless", "linux", config.Config{IsHeadless: true}, 0, "headless-daemon"},
		{"config", "linux", config.Config{UserHelperEnabled: true}, 1000, "config"},
	}
	for _, tc := range cases {
		if got := userHelperBrokerReason(tc.goos, &tc.cfg, tc.euid); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}
