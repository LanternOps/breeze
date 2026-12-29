package collectors

import "strings"

// sqlServerReleases maps the major version of a SQL Server build to its name.
var sqlServerReleases = map[string]string{
	"10": "2008",
	"11": "2012",
	"12": "2014",
	"13": "2016",
	"14": "2017",
	"15": "2019",
	"16": "2022",
	"17": "2025",
}

// sqlServerInstanceItem describes one SQL Server instance as installed software,
// with its patch level as the version (#15625). The entries of the Uninstall key
// keep the version of the first installation, or show none, so they do not tell
// whether the instance is patched.
//
// instanceID is the registry id, for example MSSQL15.SQLEXPRESS. A patch level that
// cannot be read is left empty: the server then says that the instance was not
// checked. The name is a contract with the server (sqlServerServicing.ts).
func sqlServerInstanceItem(instance, instanceID, patchLevel string) (SoftwareItem, bool) {
	instance = strings.TrimSpace(instance)
	patchLevel = strings.TrimSpace(patchLevel)
	major, _, _ := strings.Cut(patchLevel, ".")
	if major == "" {
		prefix, _, _ := strings.Cut(instanceID, ".")
		major = strings.TrimPrefix(strings.ToUpper(prefix), "MSSQL")
	}
	// MSSQL10_50 is 2008 R2; its build starts with 10 as well.
	major, _, _ = strings.Cut(major, "_")
	release, ok := sqlServerReleases[major]
	if instance == "" || !ok {
		return SoftwareItem{}, false
	}
	return sanitizeSoftwareInventoryItem(SoftwareItem{
		Name:    "Microsoft SQL Server " + release + " instance " + instance,
		Version: patchLevel,
		Vendor:  "Microsoft Corporation",
	}), true
}
