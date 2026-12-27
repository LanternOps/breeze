package security

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func withDefenderOutput(t *testing.T, output string, runErr error) *int {
	t.Helper()
	installFakeDefenderHost(t, &fakeDefenderHost{moduleInstalled: true})
	runs := 0
	runDefenderPowerShell = func(time.Duration, string) (string, error) {
		runs++
		return output, runErr
	}
	return &runs
}

func TestCollectDefenderDetections(t *testing.T) {
	withDefenderOutput(t, "WARNING: noise\r\n"+
		`{"detections":[{"detectionId":"{A1}","threatId":"2147519003","threatName":"Virus:DOS/EICAR_Test_File","severityId":5,"categoryId":42,"statusId":3,`+
		`"initialDetectionTime":"2026-12-20T10:00:00.0000000Z","statusChangedTime":"2026-12-20T10:01:00.0000000Z","processName":"C:\\x.exe","resources":["file:_C:\\Users\\ömer\\eicar.com"]},`+
		`{"detectionId":" ","statusId":1},{"detectionId":"`+strings.Repeat("x", 101)+`","statusId":1}]}`+"\r\ntrailing text", nil)

	got, err := collectDefenderDetections()
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("got %d detections, want only the one with a usable ID", len(got))
	}
	d := got[0]
	if d.DetectionID != "{A1}" || d.SeverityID != 5 || d.StatusID != 3 || d.Resources[0] != `file:_C:\Users\ömer\eicar.com` {
		t.Fatalf("unexpected detection: %+v", d)
	}
}

func TestCollectDefenderDetectionsBounds(t *testing.T) {
	entry := `{"detectionId":"{%d}","resources":[` + strings.TrimSuffix(strings.Repeat(`"`+strings.Repeat("ş", 1500)+`",`, 12), ",") + `]}`
	var entries []string
	for i := range 120 {
		entries = append(entries, fmt.Sprintf(entry, i))
	}
	withDefenderOutput(t, `{"detections":[`+strings.Join(entries, ",")+`]}`, nil)
	got, err := collectDefenderDetections()
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 100 || len(got[0].Resources) != 10 || len([]rune(got[0].Resources[0])) != 1000 {
		t.Fatalf("limits not applied: %d detections, %d resources", len(got), len(got[0].Resources))
	}
}

func TestCollectDefenderDetectionsEmptyAndErrors(t *testing.T) {
	withDefenderOutput(t, `{"detections":[]}`, nil)
	if got, err := collectDefenderDetections(); err != nil || len(got) != 0 {
		t.Fatalf("empty list: got %v, %v", got, err)
	}
	for _, output := range []string{"", "Get-MpThreatDetection : error", `{"detections":[{`} {
		withDefenderOutput(t, output, nil)
		if _, err := collectDefenderDetections(); err == nil || errors.Is(err, ErrNotSupported) {
			t.Errorf("output %q: err = %v, want a read error", output, err)
		}
	}
	withDefenderOutput(t, "", errDefenderStatusTimeout)
	if _, err := collectDefenderDetections(); err == nil || errors.Is(err, ErrNotSupported) {
		t.Errorf("timeout: err = %v, want a read error", err)
	}
}

func TestCollectDefenderDetectionsClosesGateWhenServiceIsDisabled(t *testing.T) {
	runs := withDefenderOutput(t, "FullyQualifiedErrorId : HRESULT 0x800106ba,Get-MpThreatDetection", errors.New("exit status 1"))
	for range 3 {
		if _, err := collectDefenderDetections(); !errors.Is(err, ErrNotSupported) {
			t.Fatalf("err = %v, want ErrNotSupported", err)
		}
	}
	if *runs != 1 {
		t.Fatalf("PowerShell started %d times, want 1", *runs)
	}
}

func TestDefenderDetectionsScriptHasNoDoubleQuotes(t *testing.T) {
	if strings.Contains(defenderDetectionsPS, `"`) {
		t.Fatal("the script is one -Command argument and must not hold double quotes")
	}
}
