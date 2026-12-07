package patching

import "strings"

// categorySecurity is the Update Ring category for a security update. See
// classifyWindowsUpdateCategory for the full list of values.
const categorySecurity = "security"

// aptPocketsIncludeSecurity reports whether an `apt list --upgradable` suite
// list names a security pocket: "jammy-security", "noble-updates,noble-security",
// Debian's "bookworm-security" or "stable-security", and Ubuntu Pro's
// "noble-infra-security" / "noble-apps-security" (#13080).
//
// apt lists every suite that carries the candidate version. A fix that is
// published to -security is copied to -updates as well, so any security
// pocket in the list is enough.
func aptPocketsIncludeSecurity(pockets string) bool {
	for _, p := range strings.Split(pockets, ",") {
		if strings.HasSuffix(strings.ToLower(strings.TrimSpace(p)), "-security") {
			return true
		}
	}
	return false
}

// yumArchSuffixes are the RPM architectures a package NEVRA can end with.
var yumArchSuffixes = []string{
	".x86_64", ".noarch", ".aarch64", ".i686", ".i386", ".ppc64le", ".ppc64", ".s390x", ".armv7hl", ".src",
}

// parseYumSecurityPackages reads `dnf updateinfo list --security` (or yum's)
// and returns the names of the packages a pending security advisory updates
// (#13080).
//
// Each advisory line carries one package as a NEVRA:
//
//	dnf4/yum:  RHSA-2024:1234 Important/Sec. openssl-libs-1:3.0.7-27.el9.x86_64
//	dnf5:      RHSA-2024:1234 security Important openssl-libs-1:3.0.7-27.el9.x86_64 2024-03-12 ...
//
// Lines without a NEVRA (headers, metadata notices) are skipped.
func parseYumSecurityPackages(output []byte) map[string]bool {
	names := map[string]bool{}
	scanner := newPatchScanner(output)
	for scanner.Scan() {
		for _, field := range strings.Fields(scanner.Text()) {
			if name := yumNameFromNEVRA(field); name != "" {
				names[name] = true
				break
			}
		}
	}
	return names
}

// yumNameFromNEVRA returns the package name of "name-[epoch:]version-release.arch",
// or "" when field is not one. The name may itself contain hyphens, so the
// version and release are the last two hyphen-separated parts.
func yumNameFromNEVRA(field string) string {
	rest := ""
	for _, arch := range yumArchSuffixes {
		if strings.HasSuffix(field, arch) {
			rest = strings.TrimSuffix(field, arch)
			break
		}
	}
	if rest == "" {
		return ""
	}
	release := strings.LastIndex(rest, "-")
	if release <= 0 {
		return ""
	}
	version := strings.LastIndex(rest[:release], "-")
	if version <= 0 {
		return ""
	}
	name := rest[:version]
	if validateYumPackageName(name) != nil {
		return ""
	}
	return name
}

// markYumSecurity sets the security category on the pending packages a
// security advisory updates. The others keep an empty category, which the
// heartbeat maps to the provider default as before.
func markYumSecurity(patches []AvailablePatch, security map[string]bool) {
	for i := range patches {
		if security[patches[i].ID] {
			patches[i].Category = categorySecurity
		}
	}
}
