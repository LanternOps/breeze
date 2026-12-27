package networkcontext

import (
	"encoding/binary"
	"sync/atomic"
	"time"
)

// Reports counts the system's reports of a network change (#12374). Mark runs
// where a report arrives, on Windows inside the system's callback, so nothing
// here blocks or allocates.
type Reports struct {
	count atomic.Uint64
	times [reportTimes]atomic.Int64
}

const reportTimes = 64

// Mark counts one report.
func (r *Reports) Mark() {
	n := r.count.Add(1) // first: whoever compares the count must not wait for the clock
	r.times[n%reportTimes].Store(time.Now().UnixNano())
}

// Count is the number of reports so far.
func (r *Reports) Count() uint64 { return r.count.Load() }

// Time is when report n was marked. Only the last 64 are kept.
func (r *Reports) Time(n uint64) time.Time { return time.Unix(0, r.times[n%reportTimes].Load()) }

// The routing messages of macOS (net/route.h). They have no build tag here, so
// that the choice below is tested on every system.
const (
	rtmVersion = 5

	rtmLosing  = 0x5
	rtmMiss    = 0x7
	rtmGet     = 0x4
	rtmLock    = 0x8
	rtmResolve = 0xb
	rtmGet2    = 0x14

	rtfLLInfo    = 0x400
	rtfWasCloned = 0x20000
)

// RoutingChange reports whether a read of the macOS routing socket holds a change
// of an interface, an address or a route. What cannot be read counts as one.
//
// Neighbour entries are routes there, and a scan and a proof make them. They have
// RTF_LLINFO; an entry that goes away may have lost it, but still has
// RTF_WASCLONED, as every route that the system derived from another one. The
// route it came from has neither, and reports for itself. Lookups and their
// failures (RTM_GET, RTM_MISS, RTM_LOSING and the like) change nothing.
func RoutingChange(b []byte) bool {
	if len(b) == 0 {
		return true
	}
	for len(b) > 0 {
		if len(b) < 4 {
			return true
		}
		length := int(binary.LittleEndian.Uint16(b)) // every Mac is little-endian
		if length < 4 || length > len(b) || b[2] != rtmVersion {
			return true
		}
		switch b[3] {
		case rtmGet, rtmGet2, rtmMiss, rtmLosing, rtmResolve, rtmLock:
		case 0x1, 0x2, 0x3: // RTM_ADD, RTM_DELETE, RTM_CHANGE
			if length < 12 || binary.LittleEndian.Uint32(b[8:])&(rtfLLInfo|rtfWasCloned) == 0 {
				return true
			}
		default:
			return true
		}
		b = b[length:]
	}
	return false
}
