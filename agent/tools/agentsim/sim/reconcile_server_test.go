package sim

import (
	"slices"
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

// believes is the server's side of never_accepted: the four rules of the
// reconcile spec, §4.3, for one command's recorded deliveries. A reference
// written from the spec, for tests only.
func believes(deliveries []caseDelivery, hello agentws.ReconcileHello) bool {
	if len(deliveries) == 0 { // rule 1: the record exists
		return false
	}
	for _, d := range deliveries {
		switch {
		case d.Session == nil: // rule 1: and none is unknown
			return false
		case !slices.Contains(hello.Lineage, *d.Session): // rule 2
			return false
		case *d.Session != hello.SessionID && !d.ConnectionEnded: // rule 3
			return false
		case time.Duration(d.SecondsAgo)*time.Second < agentws.ReconcileInFlightWindow: // rule 4
			return false
		}
	}
	return true
}
