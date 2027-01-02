package vss

import (
	"slices"
	"strings"
	"testing"
	"time"
)

// volsnapEvent is an event as wevtutil prints it. The values of volsnap are the
// device it is about, the copied volume and the volume that keeps the copies.
func volsnapEvent(provider, id string, values ...string) string {
	var data strings.Builder
	for _, v := range values {
		data.WriteString("<Data>" + v + "</Data>")
	}
	return `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='` + provider + `'/>` +
		`<EventID Qualifiers='16390'>` + id + `</EventID><Level>4</Level><TimeCreated SystemTime='2026-12-27T10:15:00.1234567Z'/>` +
		`<Channel>System</Channel><Computer>PC01</Computer><Security/></System><EventData>` + data.String() + `<Binary>00000000</Binary></EventData></Event>`
}

func TestShadowLossOf(t *testing.T) {
	const ours, another = `\Device\HarddiskVolumeShadowCopy7`, `\Device\HarddiskVolumeShadowCopy3`
	for _, tc := range []struct {
		name   string
		events []string
		want   ShadowLoss
	}{
		{"the oldest copy was deleted for the limit, ours", []string{volsnapEvent("volsnap", "33", ours, "C:", "C:")}, ShadowLossLimit},
		{"no copy is named", []string{volsnapEvent("volsnap", "33", "", "C:", "C:")}, ShadowLossLimit},
		{"another copy is named", []string{volsnapEvent("volsnap", "33", another, "C:", "C:")}, ShadowLossUnknown},
		{"all copies went because of the limit", []string{volsnapEvent("volsnap", "36", another, "C:", "C:")}, ShadowLossLimit},
		{"all copies went because the drive was busy", []string{volsnapEvent("volsnap", "25", another, "C:", "C:")}, ShadowLossBusy},
		{"newer name of the source", []string{volsnapEvent("Volsnap", "36", ours, `c:\`, "D:")}, ShadowLossLimit},
		{"named after the old source", []string{volsnapEvent("Microsoft-Windows-X' EventSourceName='volsnap", "25", ours, "C:", "C:")}, ShadowLossBusy},
		{"another drive, whose copies are on this one", []string{volsnapEvent("volsnap", "36", ours, "D:", "C:")}, ShadowLossUnknown},
		{"another source with the same number", []string{volsnapEvent("Microsoft-Windows-Time-Service", "36", ours, "C:", "C:")}, ShadowLossUnknown},
		{"another event", []string{volsnapEvent("volsnap", "98", ours, "C:", "C:")}, ShadowLossUnknown},
		{"the first one that fits counts", []string{
			volsnapEvent("volsnap", "33", another, "C:", "C:"),
			volsnapEvent("volsnap", "25", ours, "C:", "C:"),
			volsnapEvent("volsnap", "36", ours, "C:", "C:"),
		}, ShadowLossBusy},
		{"a computer name in an old code page", []string{strings.Replace(volsnapEvent("volsnap", "36", ours, "C:", "C:"), "PC01", "B\xdcRO", 1)}, ShadowLossLimit},
		{"named values, as newer drivers write them", []string{strings.NewReplacer(
			"<EventData><Data>", "<EventData><Data Name='DeviceName'>", "<Data>C:", "<Data Name='VolumeName'>C:",
		).Replace(volsnapEvent("Volsnap", "33", ours, "C:", "C:"))}, ShadowLossLimit},
		{"values of an own shape", []string{strings.NewReplacer(
			"<EventData>", "<UserData><Info xmlns='urn:x'>", "</EventData>", "</Info></UserData>", "<Data>", "<Name>", "</Data>", "</Name>",
		).Replace(volsnapEvent("Volsnap", "25", ours, "C:", "C:"))}, ShadowLossBusy},
		// 24 names the volume whose copies are at risk before the full one.
		{"the drive is full", []string{volsnapEvent("volsnap", "24", "", "C:", "D:")}, ShadowLossFull},
		{"this drive is full, the copies are of another", []string{volsnapEvent("volsnap", "24", "", "D:", "C:")}, ShadowLossUnknown},
		{"full, then the copies went", []string{volsnapEvent("volsnap", "24", "", "C:", "C:"), volsnapEvent("volsnap", "35", ours, "C:", "C:")}, ShadowLossFull},
		{"full, then no room in time", []string{volsnapEvent("volsnap", "24", "", "C:", "C:"), volsnapEvent("volsnap", "25", ours, "C:", "C:")}, ShadowLossFull},
		{"full, but the limit was reached", []string{volsnapEvent("volsnap", "24", "", "C:", "C:"), volsnapEvent("volsnap", "36", ours, "C:", "C:")}, ShadowLossLimit},
		{"no more room, no reason", []string{volsnapEvent("volsnap", "35", another, "C:", "C:")}, ShadowLossNoRoom},
		{"no more room, then full", []string{volsnapEvent("volsnap", "35", ours, "C:", "C:"), volsnapEvent("volsnap", "24", "", "C:", "C:")}, ShadowLossFull},
		{"no room in time, then full", []string{volsnapEvent("volsnap", "25", ours, "C:", "C:"), volsnapEvent("volsnap", "24", "", "C:", "C:")}, ShadowLossFull},
		{"no room in time, then another drive is full", []string{volsnapEvent("volsnap", "25", ours, "C:", "C:"), volsnapEvent("volsnap", "24", "", "D:", "C:")}, ShadowLossBusy},
		{"the limit, then full", []string{volsnapEvent("volsnap", "36", ours, "C:", "C:"), volsnapEvent("volsnap", "24", "", "C:", "C:")}, ShadowLossLimit},
		{"the oldest copy for the limit, then full", []string{volsnapEvent("volsnap", "33", ours, "C:", "C:"), volsnapEvent("volsnap", "24", "", "C:", "C:")}, ShadowLossLimit},
		{"none", nil, ShadowLossUnknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := shadowLossOf([]byte("<Events>\r\n"+strings.Join(tc.events, "\r\n")+"</Events>"), "C:", copyRoot(7))
			if err != nil || got != tc.want {
				t.Errorf("got %d, want %d: %v", got, tc.want, err)
			}
		})
	}
	if got, err := shadowLossOf(nil, "C:", copyRoot(7)); err != nil || got != ShadowLossUnknown {
		t.Errorf("no output: %d, %v", got, err)
	}
	if got, err := shadowLossOf([]byte("Access is denied."), "C:", copyRoot(7)); err == nil || got != ShadowLossUnknown {
		t.Errorf("no events: %d, %v", got, err)
	}
}

func TestVolsnapQuery(t *testing.T) {
	since := time.Date(2026, 12, 27, 12, 15, 0, 5e6, time.FixedZone("", 2*3600))
	want := []string{
		"qe", "System",
		"/q:*[System[(EventID=24 or EventID=25 or EventID=33 or EventID=35 or EventID=36) and TimeCreated[@SystemTime>='2026-12-27T10:15:00.005Z']]]",
		"/f:xml", "/e:Events", "/c:100",
	}
	if got := volsnapQuery(since); !slices.Equal(got, want) {
		t.Errorf("got  %q\nwant %q", got, want)
	}
}

func TestParseWMIDateTime(t *testing.T) {
	tests := []struct {
		in   string
		want time.Time
	}{
		{"20260902180311.000000-000", time.Date(2026, 9, 2, 18, 3, 11, 0, time.UTC)},
		// CIM offsets are minutes east of UTC: +060 is 17:03:11Z.
		{"20260902180311.123456+060", time.Date(2026, 9, 2, 17, 3, 11, 123456000, time.UTC)},
		{"20260902180311.000000-300", time.Date(2026, 9, 2, 23, 3, 11, 0, time.UTC)},
		{"garbage", time.Time{}},
		{"", time.Time{}},
	}
	for _, tc := range tests {
		got := ParseWMIDateTime(tc.in)
		if !got.Equal(tc.want) {
			t.Fatalf("ParseWMIDateTime(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
}
