package security

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// fakeBitdefenderHost is an in-memory macOS/Linux host for the Bitdefender
// probe, so detection is exercised on every OS.
type fakeBitdefenderHost struct {
	files      map[string]bool
	processes  map[string]bool
	units      map[string]bool
	appVersion string
	appErr     error
	psOutput   string
	psErr      error
}

func (h fakeBitdefenderHost) probes() bitdefenderProbes {
	return bitdefenderProbes{
		fileExists:     func(path string) bool { return h.files[path] },
		processRunning: func(name string) bool { return h.processes[name] },
		unitActive:     func(unit string) bool { return h.units[unit] },
		bundleString: func(appPath, key string) (string, error) {
			if appPath != macBitdefenderAppPath || key != "CFBundleShortVersionString" {
				return "", errors.New("unexpected read " + appPath + " " + key)
			}
			return h.appVersion, h.appErr
		},
		productStatus: func() (string, error) { return h.psOutput, h.psErr },
	}
}

func TestDetectMacBitdefender(t *testing.T) {
	cases := []struct {
		name         string
		host         fakeBitdefenderHost
		wantDetected bool
		wantVersion  string
		wantRTP      bool
		wantPath     string
	}{
		{
			name: "daemon and app installed, daemon running",
			host: fakeBitdefenderHost{
				files:      map[string]bool{macBitdefenderDaemonBinary: true, macBitdefenderAppPath: true},
				processes:  map[string]bool{macBitdefenderProcess: true},
				appVersion: "8.26.11.200058\n",
			},
			wantDetected: true, wantVersion: "8.26.11.200058", wantRTP: true, wantPath: macBitdefenderDaemonBinary,
		},
		{
			name: "installed but daemon stopped",
			host: fakeBitdefenderHost{
				files:      map[string]bool{macBitdefenderDaemonBinary: true, macBitdefenderAppPath: true},
				appVersion: "8.26.11.200058",
			},
			wantDetected: true, wantVersion: "8.26.11.200058", wantRTP: false, wantPath: macBitdefenderDaemonBinary,
		},
		{
			name: "daemon only, no app bundle",
			host: fakeBitdefenderHost{
				files:     map[string]bool{macBitdefenderDaemonBinary: true},
				processes: map[string]bool{macBitdefenderProcess: true},
			},
			wantDetected: true, wantRTP: true, wantPath: macBitdefenderDaemonBinary,
		},
		{
			name: "unreadable Info.plist never blocks attribution",
			host: fakeBitdefenderHost{
				files:     map[string]bool{macBitdefenderAppPath: true},
				processes: map[string]bool{macBitdefenderProcess: true},
				appErr:    errors.New("defaults: timeout"),
			},
			wantDetected: true, wantRTP: true, wantPath: macBitdefenderAppPath,
		},
		{
			// A look-alike process with no install artifact must not spoof posture.
			name:         "process without install artifact",
			host:         fakeBitdefenderHost{processes: map[string]bool{macBitdefenderProcess: true}},
			wantDetected: false,
		},
		{
			name:         "not installed",
			host:         fakeBitdefenderHost{},
			wantDetected: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			product, version, err := detectMacBitdefender(tc.host.probes())
			assertBitdefenderResult(t, product, version, err, tc.wantDetected, tc.wantVersion, tc.wantRTP, tc.wantPath)
		})
	}
}

const bduitoolOn = `Product version: 7.10.1.200356
Engines version: 7.99876
Last product update: 2026-12-17 10:02:11
Antimalware status: On
NetworkMonitor status: Off
`

func TestDetectLinuxBitdefender(t *testing.T) {
	installed := map[string]bool{linuxBitdefenderCLI: true, linuxBitdefenderDaemon: true}

	cases := []struct {
		name         string
		host         fakeBitdefenderHost
		wantDetected bool
		wantVersion  string
		wantRTP      bool
		wantPath     string
	}{
		{
			name:         "bduitool reports antimalware on",
			host:         fakeBitdefenderHost{files: installed, processes: map[string]bool{linuxBitdefenderProcess: true}, psOutput: bduitoolOn},
			wantDetected: true, wantVersion: "7.10.1.200356", wantRTP: true, wantPath: linuxBitdefenderDaemon,
		},
		{
			// The product's own report wins over a running daemon.
			name: "bduitool reports antimalware off while daemon runs",
			host: fakeBitdefenderHost{
				files:     installed,
				processes: map[string]bool{linuxBitdefenderProcess: true},
				psOutput:  "Product version: 7.10.1.200356\nAntimalware status: Off\n",
			},
			wantDetected: true, wantVersion: "7.10.1.200356", wantRTP: false, wantPath: linuxBitdefenderDaemon,
		},
		{
			name:         "bduitool fails, unit active",
			host:         fakeBitdefenderHost{files: installed, units: map[string]bool{linuxBitdefenderUnit: true}, psErr: errors.New("exit status 1")},
			wantDetected: true, wantRTP: true, wantPath: linuxBitdefenderDaemon,
		},
		{
			name:         "bduitool without a status line keeps the daemon reading",
			host:         fakeBitdefenderHost{files: map[string]bool{linuxBitdefenderCLI: true}, processes: map[string]bool{linuxBitdefenderProcess: true}, psOutput: "Product version: 7.10.1.200356\n"},
			wantDetected: true, wantVersion: "7.10.1.200356", wantRTP: true, wantPath: linuxBitdefenderCLI,
		},
		{
			name:         "installed, nothing running",
			host:         fakeBitdefenderHost{files: map[string]bool{linuxBitdefenderDaemon: true}},
			wantDetected: true, wantRTP: false, wantPath: linuxBitdefenderDaemon,
		},
		{
			name:         "process without install artifact",
			host:         fakeBitdefenderHost{processes: map[string]bool{linuxBitdefenderProcess: true}},
			wantDetected: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			product, version, err := detectLinuxBitdefender(tc.host.probes())
			assertBitdefenderResult(t, product, version, err, tc.wantDetected, tc.wantVersion, tc.wantRTP, tc.wantPath)
		})
	}
}

func assertBitdefenderResult(t *testing.T, product *AVProduct, version string, err error, wantDetected bool, wantVersion string, wantRTP bool, wantPath string) {
	t.Helper()
	if !wantDetected {
		if !errors.Is(err, ErrNotSupported) || product != nil {
			t.Fatalf("want ErrNotSupported and no product, got product=%v err=%v", product, err)
		}
		return
	}
	if err != nil || product == nil {
		t.Fatalf("want a product, got product=%v err=%v", product, err)
	}
	if product.Provider != "bitdefender" {
		t.Errorf("provider = %q, want bitdefender", product.Provider)
	}
	if product.RealTimeProtection != wantRTP {
		t.Errorf("realTimeProtection = %v, want %v", product.RealTimeProtection, wantRTP)
	}
	if version != wantVersion {
		t.Errorf("version = %q, want %q", version, wantVersion)
	}
	if product.PathToSignedProduct != wantPath {
		t.Errorf("path = %q, want %q", product.PathToSignedProduct, wantPath)
	}
}

func TestParseBduitoolProductStatus(t *testing.T) {
	cases := []struct {
		name      string
		in        string
		version   string
		known, on bool
	}{
		{"on", bduitoolOn, "7.10.1.200356", true, true},
		{"off, odd spacing and case", "  PRODUCT VERSION :  7.6.1.200235 \r\n antimalware status:OFF\r\n", "7.6.1.200235", true, false},
		{"unknown status value", "Antimalware status: Updating\n", "", false, false},
		{"empty", "", "", false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := parseBduitoolProductStatus(tc.in)
			if got.version != tc.version || got.antimalwareKnown != tc.known || got.antimalwareOn != tc.on {
				t.Fatalf("got %+v, want version=%q known=%v on=%v", got, tc.version, tc.known, tc.on)
			}
		})
	}
}

func TestApplyBitdefenderSource(t *testing.T) {
	product := &AVProduct{DisplayName: bitdefenderDisplayName, Provider: "bitdefender", RealTimeProtection: true}

	t.Run("claims provider when none identified", func(t *testing.T) {
		status := SecurityStatus{Provider: "other"}
		tally := avTally{}
		applyBitdefenderSource(&status, &tally, func() (*AVProduct, string, error) { return product, "8.26.11", nil })
		if status.Provider != "bitdefender" || status.ProviderVersion != "8.26.11" {
			t.Fatalf("provider=%q version=%q", status.Provider, status.ProviderVersion)
		}
		if !tally.providerIdentified || !tally.realTime || !tally.collected || tally.failed {
			t.Fatalf("tally = %+v", tally)
		}
		if len(status.AVProducts) != 1 {
			t.Fatalf("avProducts = %d", len(status.AVProducts))
		}
	})

	t.Run("not installed changes nothing", func(t *testing.T) {
		status := SecurityStatus{Provider: "other"}
		tally := avTally{}
		applyBitdefenderSource(&status, &tally, func() (*AVProduct, string, error) { return nil, "", ErrNotSupported })
		if status.Provider != "other" || tally.collected || tally.failed || len(tally.errs) != 0 {
			t.Fatalf("status=%+v tally=%+v", status, tally)
		}
	})

	t.Run("probe error is recorded", func(t *testing.T) {
		status := SecurityStatus{Provider: "other"}
		tally := avTally{}
		applyBitdefenderSource(&status, &tally, func() (*AVProduct, string, error) { return nil, "", errors.New("boom") })
		if !tally.failed || len(tally.errs) != 1 || status.Provider != "other" {
			t.Fatalf("status=%+v tally=%+v", status, tally)
		}
	})
}

func TestLinuxRootProcessFromBinary(t *testing.T) {
	const binary = "/opt/bitdefender-security-tools/bin/bdsecd"

	mkproc := func(t *testing.T, root, pid, exe string, uid int) {
		t.Helper()
		dir := filepath.Join(root, pid)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(exe, filepath.Join(dir, "exe")); err != nil {
			t.Fatal(err)
		}
		status := fmt.Sprintf("Name:\tbdsecd\nUid:\t%d\t%d\t%d\t%d\n", uid, uid, uid, uid)
		if err := os.WriteFile(filepath.Join(dir, "status"), []byte(status), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	cases := []struct {
		name string
		exe  string
		uid  int
		want bool
	}{
		{"vendor binary as root", binary, 0, true},
		{"vendor binary replaced on disk (upgrade)", binary + " (deleted)", 0, true},
		// Strix (#14409): a local user's look-alike must not read as protection.
		{"look-alike named bdsecd as a user", "/home/mallory/bdsecd", 1000, false},
		{"look-alike named bdsecd as root elsewhere", "/tmp/bdsecd", 0, false},
		{"vendor binary as a non-root user", binary, 1000, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			mkproc(t, root, "4242", tc.exe, tc.uid)
			if err := os.MkdirAll(filepath.Join(root, "self"), 0o755); err != nil {
				t.Fatal(err)
			}
			if got := linuxRootProcessFromBinary(root, binary); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}

	if linuxRootProcessFromBinary(filepath.Join(t.TempDir(), "missing"), binary) {
		t.Fatal("missing procRoot must read as not running")
	}
}
