//go:build linux

package collectors

import (
	"fmt"
	"strings"
	"testing"
)

func TestParseAptOutputCapsAndTruncates(t *testing.T) {
	c := NewPatchCollector()
	longName := strings.Repeat("pkg", collectorStringLimit+24)

	var output strings.Builder
	output.WriteString("Listing...\n")
	for i := 0; i < collectorResultLimit+5; i++ {
		fmt.Fprintf(&output, "%s%d/stable 1.%d amd64 [upgradable from: %s]\n", longName, i, i, longName)
	}

	patches := c.parseAptOutput([]byte(output.String()))
	if len(patches) != collectorResultLimit {
		t.Fatalf("expected %d apt patches, got %d", collectorResultLimit, len(patches))
	}
	if !strings.Contains(patches[0].Name, "[truncated]") {
		t.Fatalf("expected truncated apt patch name, got %q", patches[0].Name)
	}
}

func TestParseYumOutputCapsAndTruncates(t *testing.T) {
	c := NewPatchCollector()
	longName := strings.Repeat("kernel", collectorStringLimit+24)

	var output strings.Builder
	for i := 0; i < collectorResultLimit+5; i++ {
		fmt.Fprintf(&output, "%s%d.x86_64 1.%d repo\n", longName, i, i)
	}

	patches := c.parseYumOutput([]byte(output.String()), "yum")
	if len(patches) != collectorResultLimit {
		t.Fatalf("expected %d yum patches, got %d", collectorResultLimit, len(patches))
	}
	if !strings.Contains(patches[0].Name, "[truncated]") {
		t.Fatalf("expected truncated yum patch name, got %q", patches[0].Name)
	}
}

func TestParseAptOutputClassifiesSecurityPocket(t *testing.T) {
	c := NewPatchCollector()
	output := "Listing... Done\n" +
		"libmount1/noble-updates,noble-security 2.39.3-9ubuntu6.7 amd64 [upgradable from: 2.39.3-9ubuntu6.6]\n" +
		"zlib1g/oldstable-security 1:1.2.13.dfsg-1+deb12u1 amd64 [upgradable from: 1:1.2.13.dfsg-1]\n" +
		"vim/noble-updates 2:9.1.0016-1ubuntu7.9 amd64 [upgradable from: 2:9.1.0016-1ubuntu7.8]\n" +
		"linux-image-generic/noble-updates 6.8.0-90.91 amd64 [upgradable from: 6.8.0-88.89]\n"

	patches := c.parseAptOutput([]byte(output))
	want := []struct{ name, version, current, category string }{
		{"libmount1", "2.39.3-9ubuntu6.7", "2.39.3-9ubuntu6.6", "security"},
		{"zlib1g", "1:1.2.13.dfsg-1+deb12u1", "1:1.2.13.dfsg-1", "security"},
		{"vim", "2:9.1.0016-1ubuntu7.9", "2:9.1.0016-1ubuntu7.8", "application"},
		{"linux-image-generic", "6.8.0-90.91", "6.8.0-88.89", "system"},
	}
	if len(patches) != len(want) {
		t.Fatalf("got %d patches, want %d", len(patches), len(want))
	}
	for i, w := range want {
		p := patches[i]
		if p.Name != w.name || p.Version != w.version || p.CurrentVer != w.current || p.Category != w.category {
			t.Errorf("patch %d = %+v, want %+v", i, p, w)
		}
	}
}
