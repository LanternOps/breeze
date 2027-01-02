package netguard

import "net"

// linkState is what tells a pulled cable. On Linux that leaves the address and
// the default route in place, so the attachments alone do not show it.
type linkState struct {
	running bool
	// changes is how often the link went up or down, where the system counts it:
	// a link that is back by the time of the read still counts as lost.
	changes uint64
	counted bool
}

// holds reports whether the link is up and never went down since then.
func (then linkState) holds(now linkState) bool {
	return now.running && (!then.counted || now.counted && now.changes == then.changes)
}

// readLink is a seam; only tests set it.
var readLink = liveLink

// watchCarrier is a seam; only tests set it. It returns a look at whether the
// link's count differs from changes, which is cheap enough for every send. A count
// that cannot be read any more differs.
var watchCarrier = liveCarrier

func liveLink(index uint32) (linkState, error) {
	iface, err := net.InterfaceByIndex(int(index))
	if err != nil {
		return linkState{}, err
	}
	state := linkState{running: iface.Flags&net.FlagRunning != 0}
	state.changes, state.counted = carrierChanges(iface.Name)
	return state, nil
}
