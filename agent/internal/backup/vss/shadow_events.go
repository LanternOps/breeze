package vss

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

// When volsnap, the driver behind shadow copies, deletes copies for lack of
// space, it says so in the System log. Told apart by number: the text of an
// event is in the language of Windows.
const (
	volsnapNoTime    = 25 // all copies of a volume went, their storage could not grow in time
	volsnapOldest    = 33 // the oldest copy went, to stay below the limit
	volsnapUserLimit = 36 // all copies of a volume went, the limit did not let their storage grow
)

// volsnapQuery is the arguments of wevtutil for these events, oldest first.
func volsnapQuery(since time.Time) []string {
	return []string{
		"qe", "System",
		fmt.Sprintf("/q:*[System[(EventID=%d or EventID=%d or EventID=%d) and TimeCreated[@SystemTime>='%s']]]",
			volsnapNoTime, volsnapOldest, volsnapUserLimit, since.UTC().Format("2006-01-02T15:04:05.000Z")),
		"/f:xml", "/e:Events", "/c:100",
	}
}

type eventValue struct {
	Text   string       `xml:",chardata"`
	Values []eventValue `xml:",any"`
}

func (v eventValue) texts() []string {
	texts := []string{v.Text}
	for _, inner := range v.Values {
		texts = append(texts, inner.texts()...)
	}
	return texts
}

// shadowLossOf finds the first event that explains the loss of the copy of
// volume ("C:") with this root.
func shadowLossOf(events []byte, volume, root string) (ShadowLoss, error) {
	var log struct {
		Events []struct {
			System struct {
				Provider struct {
					Name   string `xml:"Name,attr"`
					Source string `xml:"EventSourceName,attr"`
				}
				EventID int
			}
			// The values are in one or the other, depending on the driver: the
			// device the event is about, the copied volume, the volume that keeps
			// the copies.
			EventData, UserData eventValue
		} `xml:"Event"`
	}
	// wevtutil may write a computer name in the code page of the console.
	err := xml.Unmarshal(bytes.ToValidUTF8(events, []byte("?")), &log)
	if errors.Is(err, io.EOF) && len(bytes.TrimSpace(events)) == 0 {
		return ShadowLossUnknown, nil
	}
	if err != nil {
		return ShadowLossUnknown, fmt.Errorf("read volsnap events: %w", err)
	}
	device := strings.TrimPrefix(root, `\\?\GLOBALROOT`)
	for _, e := range log.Events {
		if p := e.System.Provider; !strings.EqualFold(p.Name, "volsnap") && !strings.EqualFold(p.Source, "volsnap") {
			continue
		}
		about, of := "", ""
		for _, value := range append(e.EventData.texts(), e.UserData.texts()...) {
			value = strings.TrimSuffix(strings.TrimSpace(value), `\`)
			if about == "" && strings.Contains(value, "HarddiskVolumeShadowCopy") {
				about = value
			}
			if of == "" && len(value) == 2 && value[1] == ':' {
				of = value
			}
		}
		if !strings.EqualFold(of, volume) {
			continue
		}
		switch e.System.EventID {
		case volsnapNoTime:
			return ShadowLossBusy, nil
		case volsnapUserLimit:
			return ShadowLossLimit, nil
		case volsnapOldest:
			// Only one copy went. It may have been an older one.
			if about == "" || strings.EqualFold(about, device) {
				return ShadowLossLimit, nil
			}
		}
	}
	return ShadowLossUnknown, nil
}
