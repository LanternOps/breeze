package collectors

import "testing"

func TestSQLServerInstanceItem(t *testing.T) {
	tests := []struct {
		instance, id, patchLevel string
		name, version            string
		ok                       bool
	}{
		{"SQLEXPRESS", "MSSQL15.SQLEXPRESS", "15.0.2220.5", "Microsoft SQL Server 2019 instance SQLEXPRESS", "15.0.2220.5", true},
		{"MSSQLSERVER", "MSSQL16.MSSQLSERVER", " 16.0.4335.5 ", "Microsoft SQL Server 2022 instance MSSQLSERVER", "16.0.4335.5", true},
		// No patch level: still listed, so that it is visible as not checked.
		{"MSSQLSERVER", "MSSQL13.MSSQLSERVER", "", "Microsoft SQL Server 2016 instance MSSQLSERVER", "", true},
		{"OLD", "MSSQL10_50.OLD", "", "Microsoft SQL Server 2008 instance OLD", "", true},
		{"", "MSSQL15.X", "15.0.2000.5", "", "", false},
		{"X", "something", "", "", "", false},
		{"X", "MSSQL99.X", "99.0.1.1", "", "", false},
	}
	for _, tt := range tests {
		item, ok := sqlServerInstanceItem(tt.instance, tt.id, tt.patchLevel)
		if ok != tt.ok || item.Name != tt.name || item.Version != tt.version {
			t.Errorf("sqlServerInstanceItem(%q, %q, %q) = %+v, %v", tt.instance, tt.id, tt.patchLevel, item, ok)
		}
		if ok && item.Vendor != "Microsoft Corporation" {
			t.Errorf("vendor = %q", item.Vendor)
		}
	}
}
