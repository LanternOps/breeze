package mssql

import (
	"errors"
	"log/slog"
	"maps"
	"strings"
	"testing"
	"time"
)

// The columns of RESTORE HEADERONLY in documented order. Later versions only
// append: 2008 has the first 52, 2014 the first 56, 2022 all 59.
var headerOnlyColumns = strings.Split("BackupName BackupDescription BackupType ExpirationDate Compressed Position DeviceType UserName ServerName "+
	"DatabaseName DatabaseVersion DatabaseCreationDate BackupSize FirstLSN LastLSN CheckpointLSN DatabaseBackupLSN BackupStartDate "+
	"BackupFinishDate SortOrder CodePage UnicodeLocaleId UnicodeComparisonStyle CompatibilityLevel SoftwareVendorId SoftwareVersionMajor "+
	"SoftwareVersionMinor SoftwareVersionBuild MachineName Flags BindingID RecoveryForkID Collation FamilyGUID HasBulkLoggedData IsSnapshot "+
	"IsReadOnly IsSingleUser HasBackupChecksums IsDamaged BeginsLogChain HasIncompleteMetaData IsForceOffline IsCopyOnly FirstRecoveryForkID "+
	"ForkPointLSN RecoveryModel DifferentialBaseLSN DifferentialBaseGUID BackupTypeDescription BackupSetGUID CompressedBackupSize Containment "+
	"KeyAlgorithm EncryptorThumbprint EncryptorType LastValidRestoreTime TimeZone CompressionAlgorithm", " ")

const (
	testFirstLSN      = "4611686018427387904000100"
	testLastLSN       = "4611686018427387904000200"
	testCheckpointLSN = "4611686018427387904000150"
	testDatabaseLSN   = "4611686018427387904000050"
)

func headerRow(columns int, override map[string]string) string {
	base := map[string]string{
		"BackupType": "1", "Compressed": "1", "Position": "1", "DeviceType": "2", "UserName": `NT AUTHORITY\SYSTEM`,
		"ServerName": `SQLHOST\SQLEXPRESS`, "DatabaseName": "AppDB", "DatabaseVersion": "904",
		"DatabaseCreationDate": "2024-02-03 04:05:06.000", "BackupSize": "3254272", "FirstLSN": testFirstLSN, "LastLSN": testLastLSN,
		"CheckpointLSN": testCheckpointLSN, "DatabaseBackupLSN": testDatabaseLSN, "BackupStartDate": "2026-05-06 07:08:09.000",
		"BackupFinishDate": "2026-05-06 07:09:10.000", "SortOrder": "52", "CodePage": "0", "UnicodeLocaleId": "1033",
		"UnicodeComparisonStyle": "196609", "CompatibilityLevel": "150", "SoftwareVendorId": "4608", "SoftwareVersionMajor": "15",
		"MachineName": "SQLHOST", "Flags": "512", "Collation": "SQL_Latin1_General_CP1_CI_AS", "IsCopyOnly": "0", "RecoveryModel": "FULL",
		"BackupTypeDescription": "Database", "CompressedBackupSize": "612345",
	}
	maps.Copy(base, override)
	row := make([]string, columns)
	for i := range row {
		row[i] = "NULL"
		if v, ok := base[headerOnlyColumns[i]]; ok {
			row[i] = v
		}
	}
	return strings.Join(row, "|")
}

func headerOutput(columns int, rows ...string) string {
	rule := make([]string, columns)
	for i := range rule {
		rule[i] = strings.Repeat("-", len(headerOnlyColumns[i]))
	}
	return strings.Join(headerOnlyColumns[:columns], "|") + "\r\n" + strings.Join(rule, "|") + "\r\n" +
		strings.Join(rows, "\r\n") + "\r\n\r\n(1 rows affected)\r\n"
}

func TestReadBackupHeader(t *testing.T) {
	type lsns struct{ first, last, checkpoint, database string }
	all := lsns{testFirstLSN, testLastLSN, testCheckpointLSN, testDatabaseLSN}
	finish := time.Date(2026, 5, 6, 7, 9, 10, 0, time.Local)
	pipe := map[string]string{"BackupName": "|nightly", "BackupDescription": "full | weekly|x"}
	moved := strings.Split(headerOutput(56, headerRow(56, nil)), "\r\n")
	for i, field := range []string{"Extra|", "-----|", "x|"} {
		moved[i] = field + moved[i]
	}

	cases := []struct {
		name   string
		out    string
		want   lsns
		finish time.Time
		copy   bool
	}{
		{"SQL Server 2008, 52 columns", headerOutput(52, headerRow(52, nil)), all, finish, false},
		{"SQL Server 2014, 56 columns", headerOutput(56, headerRow(56, nil)), all, finish, false},
		{"SQL Server 2022, 59 columns", headerOutput(59, headerRow(59, nil)), all, finish, false},
		{"a new column in front", strings.Join(moved, "\r\n"), all, finish, false},
		{"separator in name and description", headerOutput(59, headerRow(59, pipe)), all, finish, false},
		{"line break in description", headerOutput(56, headerRow(56, map[string]string{"BackupDescription": "one\r\ntwo"})), all, finish, false},
		// Lines are joined into one value, not into one more field: a row that is
		// not shifted still reports its good positions beside a bad one.
		{"line break in description, one bad position",
			headerOutput(56, headerRow(56, map[string]string{"BackupDescription": "one\r\ntwo", "LastLSN": "NULL"})),
			lsns{testFirstLSN, "", testCheckpointLSN, testDatabaseLSN}, finish, false},
		{"line break and separators in description",
			headerOutput(56, headerRow(56, map[string]string{"BackupDescription": "one|x\r\ntwo"})), all, finish, false},
		{"separator after the positions cannot be placed", headerOutput(56, headerRow(56, map[string]string{"MachineName": "A|B"})), lsns{}, time.Time{}, false},
		// Each of these leaves two of the three checks on a shifted row satisfied.
		{"shifted row with a bad start date", headerOutput(56, headerRow(56, map[string]string{"BackupName": "a|b", "BackupStartDate": "NULL"})), lsns{}, time.Time{}, false},
		{"shifted row with a bad finish date", headerOutput(56, headerRow(56, map[string]string{"BackupName": "a|b", "BackupFinishDate": "NULL"})), lsns{}, time.Time{}, false},
		{"shifted row with a bad position", headerOutput(56, headerRow(56, map[string]string{"BackupName": "a|b", "LastLSN": "NULL"})), lsns{}, time.Time{}, false},
		{"copy-only not said", headerOutput(56, headerRow(56, map[string]string{"IsCopyOnly": "NULL"})), all, finish, false},
		{"copy-only", headerOutput(56, headerRow(56, map[string]string{"IsCopyOnly": "1"})), all, finish, true},
		{"empty output", "", lsns{}, time.Time{}, false},
		{"header without a row", headerOutput(56), lsns{}, time.Time{}, false},
		{"row without a header", headerRow(56, nil) + "\r\n", lsns{}, time.Time{}, false},
		{"two backup sets", headerOutput(56, headerRow(56, nil), headerRow(56, nil)), lsns{}, time.Time{}, false},
		{"error text", "Msg 3201, Level 16, State 2, Server SQLHOST, Line 1\r\nCannot open backup device.\r\n", lsns{}, time.Time{}, false},
		{"rounded, grouped, negative and NULL numbers", headerOutput(56, headerRow(56, map[string]string{
			"FirstLSN": "4.6116860184273879E+24", "LastLSN": "4,611,686", "CheckpointLSN": "-5", "DatabaseBackupLSN": "NULL",
		})), lsns{}, finish, false},
		{"one bad value leaves the others", headerOutput(56, headerRow(56, map[string]string{"LastLSN": "42000,00"})),
			lsns{testFirstLSN, "", testCheckpointLSN, testDatabaseLSN}, finish, false},
		{"largest and too large", headerOutput(56, headerRow(56, map[string]string{
			"FirstLSN": strings.Repeat("9", 25), "LastLSN": strings.Repeat("9", 26),
		})), lsns{strings.Repeat("9", 25), "", testCheckpointLSN, testDatabaseLSN}, finish, false},
		{"localized date", headerOutput(56, headerRow(56, map[string]string{"BackupFinishDate": "06.05.2026 07:09:10"})), all, time.Time{}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resetTrustCertProbe(t)
			r := &recordingRunner{responses: []fakeResponse{{out: []byte(tc.out)}}}
			withRecordingRunner(t, r)
			result := &BackupResult{BackupType: "full"}
			readBackupHeader(".", `C:\Backups\AppDB_full_20260506_070809.bak`, result)
			got := lsns{result.FirstLSN, result.LastLSN, result.CheckpointLSN, result.DatabaseLSN}
			if got != tc.want {
				t.Errorf("positions = %+v, want %+v", got, tc.want)
			}
			if !result.FinishedAt.Equal(tc.finish) {
				t.Errorf("finished = %v, want %v", result.FinishedAt, tc.finish)
			}
			if result.CopyOnly != tc.copy {
				t.Errorf("copy-only = %v, want %v", result.CopyOnly, tc.copy)
			}
		})
	}
}

// SQL Server prints local time without an offset. A time that occurs twice, or
// never, where the clocks change must not be reported an hour off.
func TestParseHeaderDate(t *testing.T) {
	for _, tc := range []struct{ zone, value, want string }{
		{"America/New_York", "2026-11-01 00:59:59.000", "2026-11-01T04:59:59Z"},
		{"America/New_York", "2026-11-01 01:15:00.000", ""},
		{"America/New_York", "2026-11-01 02:00:00.000", "2026-11-01T07:00:00Z"},
		{"America/New_York", "2026-03-08 02:30:00.000", ""},
		{"America/New_York", "2026-03-08 03:30:00.000", "2026-03-08T07:30:00Z"},
		{"Europe/Berlin", "2026-10-25 02:30:00.000", ""},
		{"Europe/Berlin", "2026-10-25 03:00:00.000", "2026-10-25T02:00:00Z"},
		{"Australia/Lord_Howe", "2026-04-05 01:45:00.000", ""},
		{"UTC", "2026-11-01 01:15:00.000", "2026-11-01T01:15:00Z"},
		{"UTC", "NULL", ""},
	} {
		loc, err := time.LoadLocation(tc.zone)
		if err != nil {
			t.Fatal(err)
		}
		got := ""
		if parsed, ok := parseHeaderDate(tc.value, loc); ok {
			got = parsed.UTC().Format(time.RFC3339)
		}
		if got != tc.want {
			t.Errorf("%s in %s = %q, want %q", tc.value, tc.zone, got, tc.want)
		}
	}
}

// Without the heading line there are no names to read the columns by.
func TestReadBackupHeaderAsksForColumnNames(t *testing.T) {
	resetTrustCertProbe(t)
	r := &recordingRunner{responses: []fakeResponse{{out: []byte(headerOutput(56, headerRow(56, nil)))}}}
	withRecordingRunner(t, r)
	readBackupHeader(".", `C:\Backups\a.bak`, &BackupResult{})
	if len(r.calls) != 1 || strings.Contains(r.calls[0], " -h ") || !strings.Contains(r.calls[0], " -W -w 65535 -s |") {
		t.Fatalf("calls = %q", r.calls)
	}
}

// SQL Server prints local time. CI machines run in UTC, where a mix-up of the
// two would go unnoticed.
func TestReadBackupHeaderReadsLocalTime(t *testing.T) {
	saved := time.Local
	time.Local = time.FixedZone("test", -5*60*60)
	t.Cleanup(func() { time.Local = saved })
	resetTrustCertProbe(t)
	withRecordingRunner(t, &recordingRunner{responses: []fakeResponse{{out: []byte(headerOutput(56, headerRow(56, nil)))}}})
	result := &BackupResult{}
	readBackupHeader(".", `C:\Backups\a.bak`, result)
	if want := time.Date(2026, 5, 6, 12, 9, 10, 0, time.UTC); !result.FinishedAt.Equal(want) {
		t.Fatalf("finished = %v, want %v", result.FinishedAt.UTC(), want)
	}
}

// sqlcmd exits with success when SQL Server reports an error, so the reason is
// in the output and has to reach the log.
func TestReadBackupHeaderLogsTheSQLError(t *testing.T) {
	var logged strings.Builder
	saved := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(saved) })
	resetTrustCertProbe(t)
	withRecordingRunner(t, &recordingRunner{responses: []fakeResponse{{out: []byte("Msg 3201, Level 16, State 2, Server X, Line 1\r\nCannot open backup device.\r\n")}}})
	readBackupHeader(".", `C:\Backups\a.bak`, &BackupResult{})
	if !strings.Contains(logged.String(), "Msg 3201") {
		t.Fatalf("log = %q", logged.String())
	}
}

// The header is read from the file the backup was just written to.
func TestRunBackupReadsTheHeader(t *testing.T) {
	resetTrustCertProbe(t)
	withMkdirAllRecorder(t)
	r := &recordingRunner{respond: func(args []string) ([]byte, error) {
		query := strings.Join(args, " ")
		switch {
		case strings.Contains(query, "'Edition'"):
			return []byte("Standard Edition (64-bit)\r\n"), nil
		case strings.Contains(query, "InstanceDefaultBackupPath"):
			return []byte(serverPathOutput(`D:\Backups`)), nil
		case strings.Contains(query, "RESTORE HEADERONLY"):
			return []byte(headerOutput(56, headerRow(56, nil))), nil
		}
		return []byte("BACKUP DATABASE successfully processed 10 pages.\r\n"), nil
	}}
	withRecordingRunner(t, r)
	result, err := runBackup("MSSQLSERVER", "AppDB", "full")
	if err != nil {
		t.Fatal(err)
	}
	if result.CheckpointLSN != testCheckpointLSN || result.DatabaseLSN != testDatabaseLSN || result.FinishedAt.IsZero() {
		t.Fatalf("result = %+v", *result)
	}
	binding, err := bindBackupFile(result.BackupFile)
	if err != nil {
		t.Fatal(err)
	}
	if last := r.calls[len(r.calls)-1]; !strings.Contains(last, binding+" RESTORE HEADERONLY") {
		t.Fatalf("last call = %q", last)
	}
}

func TestReadBackupHeaderFailureLeavesResultUntouched(t *testing.T) {
	resetTrustCertProbe(t)
	withRecordingRunner(t, &recordingRunner{responses: []fakeResponse{{err: errors.New("exit status 1")}}})
	result := &BackupResult{BackupType: "log", SizeBytes: 7}
	readBackupHeader(".", `C:\Backups\a.trn`, result)
	if *result != (BackupResult{BackupType: "log", SizeBytes: 7}) {
		t.Fatalf("result = %+v", *result)
	}
}

// Differentials build on Breeze's own full backups only while those are
// ordinary ones: a copy-only full never becomes a differential base.
func TestFullBackupIsNotCopyOnly(t *testing.T) {
	query, err := buildBackupQuery("AppDB", `C:\Backups\a.bak`, "full", true)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToUpper(query), "COPY_ONLY") {
		t.Fatalf("query = %q", query)
	}
}
