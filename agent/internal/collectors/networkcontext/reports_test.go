package networkcontext

import (
	"encoding/binary"
	"slices"
	"testing"
	"time"
)

func routingMessage(kind byte, flags uint32) []byte {
	b := make([]byte, 92)
	binary.LittleEndian.PutUint16(b, uint16(len(b)))
	b[2], b[3] = rtmVersion, kind
	binary.LittleEndian.PutUint32(b[8:], flags)
	return b
}

func TestRoutingChange(t *testing.T) {
	const up, gateway, host, static, ifscope = 0x1, 0x2, 0x4, 0x800, 0x1000000
	neighbour := routingMessage(0x1, up|host|rtfLLInfo|rtfWasCloned|ifscope)
	link := routingMessage(0xe, 0)
	short := routingMessage(0xe, 0)
	binary.LittleEndian.PutUint16(short, 400)
	otherVersion := routingMessage(0x1, rtfLLInfo)
	otherVersion[2] = 9
	for name, c := range map[string]struct {
		read []byte
		want bool
	}{
		"neighbour added":                 {neighbour, false},
		"neighbour changed":               {routingMessage(0x3, up|host|rtfLLInfo), false},
		"neighbour gone, flag lost":       {routingMessage(0x2, host|rtfWasCloned), false},
		"cloned through a gateway":        {routingMessage(0x1, up|gateway|host|rtfWasCloned), false},
		"lookup":                          {routingMessage(rtmGet, up|gateway|static), false},
		"lookup failed":                   {routingMessage(rtmMiss, 0), false},
		"no answer to a connect":          {routingMessage(rtmLosing, up|host), false},
		"default route added":             {routingMessage(0x1, up|gateway|static), true},
		"default route gone":              {routingMessage(0x2, gateway|static|ifscope), true},
		"host route set by hand":          {routingMessage(0x1, up|gateway|host|static), true},
		"redirect":                        {routingMessage(0x6, up|gateway|host), true},
		"interface":                       {link, true},
		"interface, other form":           {routingMessage(0x12, 0), true},
		"address added":                   {routingMessage(0xc, 0), true},
		"address gone":                    {routingMessage(0xd, 0), true},
		"unknown kind":                    {routingMessage(0x7f, 0), true},
		"neighbours, then a link":         {slices.Concat(neighbour, neighbour, link), true},
		"neighbours only":                 {slices.Concat(neighbour, neighbour), false},
		"empty":                           {nil, true},
		"cut off":                         {neighbour[:3], true},
		"longer than the read":            {short, true},
		"another version":                 {otherVersion, true},
		"neighbour, then something short": {append(slices.Clone(neighbour), 1), true},
	} {
		if got := RoutingChange(c.read); got != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}

func TestReports(t *testing.T) {
	var r Reports
	before := time.Now()
	for range 3 * reportTimes {
		r.Mark()
	}
	if at := r.Time(r.Count()); r.Count() != 3*reportTimes || at.Before(before.Add(-time.Second)) || at.After(time.Now().Add(time.Second)) {
		t.Fatal(r.Count(), at)
	}
	if n := testing.AllocsPerRun(100, r.Mark); n != 0 {
		t.Fatalf("Mark allocates: %v", n)
	}
}
