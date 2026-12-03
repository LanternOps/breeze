package unifi

import (
	"bytes"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"
)

// maxPoeTextLen bounds the controller's PoE standard/state strings; anything
// longer is not a value this collector recognises and is dropped.
const maxPoeTextLen = 64

// detailPoeWire is one port's `poe` object on the device DETAIL response. Each
// member is decoded on its own so one malformed value costs only that value.
type detailPoeWire struct {
	Standard json.RawMessage `json:"standard"`
	Type     json.RawMessage `json:"type"`
	Enabled  json.RawMessage `json:"enabled"`
	State    json.RawMessage `json:"state"`
}

// poeText decodes a bounded, printable JSON string; anything else is absent.
func poeText(raw json.RawMessage) string {
	var s string
	if len(raw) == 0 || json.Unmarshal(raw, &s) != nil {
		return ""
	}
	s = strings.TrimSpace(s)
	if len(s) > maxPoeTextLen || !utf8.ValidString(s) {
		return ""
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return ""
		}
	}
	return s
}

// poeType reads poe.type as either a JSON integer (what the controller sends)
// or a numeric string (what the OpenAPI enum documents). Fractions, negatives,
// out-of-range numbers and anything non-numeric are absent.
func poeType(raw json.RawMessage) *int {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil
	}
	text := string(raw)
	if raw[0] == '"' {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return nil
		}
		text = strings.TrimSpace(s)
	}
	n, err := strconv.ParseInt(text, 10, 32)
	if err != nil || n < 0 || n > math.MaxInt32 {
		return nil
	}
	v := int(n)
	return &v
}

// poePortOf maps one detail port that carries a `poe` key. ok is false when the
// port has no `poe` key (an optical port is not a PoE port) or the `poe` value
// is not an object; the port's topology row is unaffected either way.
func poePortOf(idx uint32, linkUp *bool, speedMbps *uint32, raw json.RawMessage) (PoePort, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '{' || idx > math.MaxInt32 {
		return PoePort{}, false
	}
	var w detailPoeWire
	if json.Unmarshal(raw, &w) != nil {
		return PoePort{}, false
	}
	p := PoePort{PortIdx: int(idx), Up: linkUp, PoeStandard: poeText(w.Standard), PoeType: poeType(w.Type),
		PoeState: strings.ToUpper(poeText(w.State))}
	if speedMbps != nil {
		v := int64(*speedMbps)
		p.LinkSpeedMbps = &v
	}
	var enabled bool
	if len(w.Enabled) > 0 && !bytes.Equal(bytes.TrimSpace(w.Enabled), []byte("null")) && json.Unmarshal(w.Enabled, &enabled) == nil {
		p.PoeEnabled = &enabled
	}
	return p, true
}
