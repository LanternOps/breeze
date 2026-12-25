package promptkinds

import (
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/noticetext"
	"github.com/breeze-rmm/agent/internal/promptcatalog"
)

// The pill's title follows the sound in every language, and is whole with any
// name.
func TestSessionTitleSaysThatTheComputerCanBeHeard(t *testing.T) {
	hearing := false
	cfg := consentCfg("block", 30_000)
	p := RemoteSession("s-sound", cfg, time.Now(), SessionHooks{Hearing: func() bool { return hearing }})
	if p.Show.Copy.Title != "Dana Reyes from Northwind IT is connected" {
		t.Fatalf("title = %q", p.Show.Copy.Title)
	}
	long := cfg
	long.TechnicianName, long.OrgName = strp(strings.Repeat("Ä", 110)), strp(strings.Repeat("田", 110))
	longPill := RemoteSession("s-long", long, time.Now(), SessionHooks{Hearing: func() bool { return hearing }})

	for _, loc := range promptcatalog.Locales {
		hearing = false
		before, err := p.Localize(loc)
		if err != nil {
			t.Fatal(err)
		}
		hearing = true
		after, err := p.Localize(loc)
		if err != nil {
			t.Fatal(err)
		}
		suffix := hearingSuffix[loc]
		if suffix == "" || after.Copy.Title != before.Copy.Title+suffix {
			t.Errorf("%s: %q became %q", loc, before.Copy.Title, after.Copy.Title)
		}
		l, err := longPill.Localize(loc)
		if err != nil {
			t.Fatal(err)
		}
		if n := noticetext.Columns(l.Copy.Title); n > noticetext.MaxColumns || !strings.HasSuffix(l.Copy.Title, suffix) || !strings.Contains(l.Copy.Title, "ÄÄÄ") || !strings.Contains(l.Copy.Title, "田田") {
			t.Errorf("%s: %d columns: %q", loc, n, l.Copy.Title)
		}
		if l.Facts[0].Value != strings.Repeat("Ä", 110) {
			t.Errorf("%s: the facts must have the full name: %+v", loc, l.Facts[0])
		}
	}
	if got := hearingSuffix["en"]; got != " and can hear this computer" {
		t.Fatalf("en = %q", got)
	}
}
