package security

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Bitdefender detection on macOS and Linux.
//
// On Windows, Bitdefender Endpoint Security Tools registers with Windows
// Security Center and providerFromName maps it to "bitdefender" (#2075).
// macOS and Linux have no such registry, so without a direct probe a host
// protected by Bitdefender reports provider="other" with real-time protection
// off, and shows as unprotected in antivirus coverage — the same gap Elastic
// Defend (status_elastic.go, #2018) and Cylance (status_mac_cylance.go, #9390)
// closed for their products.
//
// macOS — Endpoint Security for Mac (GravityZone):
//   - /Library/Bitdefender/AVP/BDLDaemon — the protection daemon binary. The
//     same path mgmtdetect's Bitdefender signature keys on. /Library is
//     writable by root only, so its presence is install evidence.
//   - /Applications/Endpoint Security for Mac.app — the UI bundle; its
//     Info.plist carries the product version.
//   - BDLDaemon — the protection daemon process (root-owned).
//
// Linux — Bitdefender Endpoint Security Tools (BEST) for Linux:
//   - /opt/bitdefender-security-tools/bin/bduitool — the local CLI;
//     `bduitool get ps` prints "Product version: …" and
//     "Antimalware status: On|Off" in plain text.
//   - bdsecd — the security daemon, run by the bdsec.service unit. Only a
//     root-owned process running the vendor binary counts as running.
//
// Real-time protection comes from the product's own report where it exists
// (bduitool on Linux). Otherwise it is the protection daemon running, as for
// Elastic Defend and Cylance.
const (
	macBitdefenderDaemonBinary = "/Library/Bitdefender/AVP/BDLDaemon"
	macBitdefenderAppPath      = "/Applications/Endpoint Security for Mac.app"
	macBitdefenderProcess      = "BDLDaemon"

	linuxBitdefenderRoot    = "/opt/bitdefender-security-tools"
	linuxBitdefenderCLI     = linuxBitdefenderRoot + "/bin/bduitool"
	linuxBitdefenderDaemon  = linuxBitdefenderRoot + "/bin/bdsecd"
	linuxBitdefenderProcess = "bdsecd"
	linuxBitdefenderUnit    = "bdsec.service"

	bitdefenderDisplayName = "Bitdefender Endpoint Security Tools"
)

// bitdefenderProbes injects the host probes so detection is unit-testable on
// any OS. processRunning must only match the vendor's own root-owned process:
// on macOS a root-owned process with that name, on Linux a root-owned process
// whose executable is the vendor binary (an unprivileged user can start a
// look-alike named bdsecd, but cannot make it root or place it in /opt).
type bitdefenderProbes struct {
	fileExists     func(path string) bool
	processRunning func(name string) bool
	unitActive     func(unit string) bool
	// bundleString reads one key from <appPath>/Contents/Info.plist (macOS).
	bundleString func(appPath, key string) (string, error)
	// productStatus runs `bduitool get ps` (Linux).
	productStatus func() (string, error)
}

func defaultBitdefenderProbes() bitdefenderProbes {
	probes := bitdefenderProbes{
		fileExists:    fileExists,
		unitActive:    linuxSystemdUnitActive,
		bundleString:  macBundleInfoString,
		productStatus: linuxBitdefenderProductStatus,
	}
	if runtime.GOOS == "darwin" {
		probes.processRunning = macRootProcessRunning
	} else {
		probes.processRunning = func(string) bool {
			return linuxRootProcessFromBinary("/proc", linuxBitdefenderDaemon)
		}
	}
	return probes
}

// getBitdefenderProduct reports Bitdefender as an AV product on macOS and
// Linux. Returns ErrNotSupported when it is absent, and on Windows, where
// Security Center already reports it.
func getBitdefenderProduct() (*AVProduct, string, error) {
	switch runtime.GOOS {
	case "darwin":
		return detectMacBitdefender(defaultBitdefenderProbes())
	case "linux":
		return detectLinuxBitdefender(defaultBitdefenderProbes())
	default:
		return nil, "", ErrNotSupported
	}
}

func detectMacBitdefender(probes bitdefenderProbes) (*AVProduct, string, error) {
	daemonInstalled := probes.fileExists(macBitdefenderDaemonBinary)
	appInstalled := probes.fileExists(macBitdefenderAppPath)

	// An install artifact is required: a running process alone is not
	// evidence, since any local user can start a binary named BDLDaemon.
	if !daemonInstalled && !appInstalled {
		return nil, "", ErrNotSupported
	}

	running := probes.processRunning(macBitdefenderProcess)

	version := ""
	if appInstalled {
		// Cosmetic: a failed Info.plist read never blocks attribution.
		if value, err := probes.bundleString(macBitdefenderAppPath, "CFBundleShortVersionString"); err == nil {
			version = strings.TrimSpace(value)
		}
	}

	product := &AVProduct{
		DisplayName:        bitdefenderDisplayName,
		Provider:           "bitdefender",
		Registered:         true,
		RealTimeProtection: running,
		// Signature freshness is not locally observable without the vendor
		// console (same stance as Elastic Defend and Cylance).
		DefinitionsUpToDate: false,
	}
	if daemonInstalled {
		product.PathToSignedProduct = macBitdefenderDaemonBinary
	} else {
		product.PathToSignedProduct = macBitdefenderAppPath
	}
	return product, version, nil
}

func detectLinuxBitdefender(probes bitdefenderProbes) (*AVProduct, string, error) {
	cliInstalled := probes.fileExists(linuxBitdefenderCLI)
	daemonInstalled := probes.fileExists(linuxBitdefenderDaemon)

	// /opt/bitdefender-security-tools is root-owned: its binaries are the
	// install evidence. A process named bdsecd alone is not.
	if !cliInstalled && !daemonInstalled {
		return nil, "", ErrNotSupported
	}

	running := probes.processRunning(linuxBitdefenderProcess) || probes.unitActive(linuxBitdefenderUnit)

	version := ""
	realTime := running
	if cliInstalled {
		if output, err := probes.productStatus(); err == nil {
			ps := parseBduitoolProductStatus(output)
			version = ps.version
			// The product's own on-access report wins over the daemon
			// heuristic when it says so explicitly; an unreadable status
			// line keeps the heuristic.
			if ps.antimalwareKnown {
				realTime = ps.antimalwareOn
			}
		}
	}

	product := &AVProduct{
		DisplayName:         bitdefenderDisplayName,
		Provider:            "bitdefender",
		Registered:          true,
		RealTimeProtection:  realTime,
		DefinitionsUpToDate: false,
	}
	if daemonInstalled {
		product.PathToSignedProduct = linuxBitdefenderDaemon
	} else {
		product.PathToSignedProduct = linuxBitdefenderCLI
	}
	return product, version, nil
}

type bduitoolStatus struct {
	version          string
	antimalwareKnown bool
	antimalwareOn    bool
}

var bduitoolVersionPattern = regexp.MustCompile(`\d+(?:\.\d+)+`)

// parseBduitoolProductStatus reads the plain-text `bduitool get ps` output:
//
//	Product version: 7.0.3.2239
//	Engines version: 7.95171
//	Antimalware status: On
//
// Keys are matched case-insensitively and values are trimmed.
func parseBduitoolProductStatus(output string) bduitoolStatus {
	var status bduitoolStatus
	for line := range strings.SplitSeq(output, "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		key = strings.ToLower(strings.TrimSpace(key))
		value = strings.TrimSpace(value)
		switch key {
		case "product version":
			status.version = bduitoolVersionPattern.FindString(value)
		case "antimalware status":
			switch strings.ToLower(value) {
			case "on", "enabled":
				status.antimalwareKnown, status.antimalwareOn = true, true
			case "off", "disabled":
				status.antimalwareKnown, status.antimalwareOn = true, false
			}
		}
	}
	return status
}

// linuxBitdefenderProductStatus runs `bduitool get ps`. The agent runs as
// root, so no sudo is needed.
func linuxBitdefenderProductStatus() (string, error) {
	output, err := runCommand(10*time.Second, linuxBitdefenderCLI, "get", "ps")
	if err != nil && strings.TrimSpace(output) == "" {
		return "", err
	}
	if strings.TrimSpace(output) == "" {
		return "", errors.New("bduitool get ps: empty output")
	}
	return output, nil
}

// applyBitdefenderSource merges the Bitdefender probe into status. It takes
// the provider label when no earlier source identified one.
func applyBitdefenderSource(status *SecurityStatus, tally *avTally, probe func() (*AVProduct, string, error)) {
	product, version, err := probe()
	if err != nil {
		if !errors.Is(err, ErrNotSupported) {
			tally.errs = append(tally.errs, err)
			tally.failed = true
		}
		return
	}
	if product == nil {
		return
	}
	tally.collected = true
	status.AVProducts = append(status.AVProducts, *product)
	if !tally.providerIdentified {
		status.Provider = product.Provider
		status.ProviderVersion = version
		tally.providerIdentified = true
	}
	if product.RealTimeProtection {
		tally.realTime = true
	}
}

// linuxRootProcessFromBinary reports whether a process owned by root runs
// exactly binary, by scanning procRoot (normally /proc). /proc/<pid>/exe is
// set by the kernel and cannot be forged by the process; a binary replaced
// on disk reads as "<path> (deleted)" and still counts, since the daemon is
// then mid-upgrade. Unreadable entries (other users' processes under
// hidepid, races with exiting processes) are skipped.
func linuxRootProcessFromBinary(procRoot, binary string) bool {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if _, err := strconv.Atoi(entry.Name()); err != nil {
			continue
		}
		dir := filepath.Join(procRoot, entry.Name())
		exe, err := os.Readlink(filepath.Join(dir, "exe"))
		if err != nil {
			continue
		}
		if strings.TrimSuffix(exe, " (deleted)") != binary {
			continue
		}
		if uid, ok := procOwnerUID(dir); ok && uid == 0 {
			return true
		}
	}
	return false
}

// procOwnerUID reads the real UID from /proc/<pid>/status ("Uid:\treal\t…").
func procOwnerUID(procDir string) (int, bool) {
	data, err := os.ReadFile(filepath.Join(procDir, "status"))
	if err != nil {
		return 0, false
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		rest, ok := strings.CutPrefix(line, "Uid:")
		if !ok {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			return 0, false
		}
		uid, err := strconv.Atoi(fields[0])
		return uid, err == nil
	}
	return 0, false
}
