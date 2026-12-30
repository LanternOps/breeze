package promptkinds

import (
	"github.com/breeze-rmm/agent/internal/noticetext"
	"github.com/breeze-rmm/agent/internal/promptcatalog"
)

// hearingSuffix goes after a session title ("... is connected") while a viewer
// can hear this computer.
var hearingSuffix = map[promptcatalog.Locale]string{
	"en":     " and can hear this computer",
	"de-DE":  " und kann diesen Computer hören",
	"es-419": " y puede oír esta computadora",
	"fr-FR":  " et peut entendre cet ordinateur",
	"fr-CA":  " et peut entendre cet ordinateur",
	"it-IT":  " e può sentire questo computer",
	"pt-BR":  " e pode ouvir este computador",
	"tr-TR":  " ve bu bilgisayarı duyabiliyor",
}

// sessionTitle is the pill's title. Long names are shortened until the sentence
// fits whole; the pill's facts carry them in full.
func (id identity) sessionTitle(loc promptcatalog.Locale, hearing bool) (string, error) {
	suffix := ""
	if hearing {
		if suffix = hearingSuffix[loc]; suffix == "" {
			suffix = hearingSuffix[promptcatalog.LocaleEN]
		}
	}
	for {
		title, err := id.render(loc, "session.title", "session.titleFrom", "session.titleOrganization", "session.titleGeneric")
		if err != nil {
			return "", err
		}
		title += suffix
		name, org := noticetext.Columns(id.name), noticetext.Columns(id.org)
		if noticetext.Columns(title) <= noticetext.MaxColumns || max(name, org) < 8 {
			return title, nil
		}
		if name >= org {
			id.name = noticetext.Shorten(id.name, name-1)
		} else {
			id.org = noticetext.Shorten(id.org, org-1)
		}
	}
}
