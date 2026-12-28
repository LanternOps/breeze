package websocket

import "time"

// Command reconcile wire shapes (#14621). The server half is
// packages/shared/src/validators/commandReconcile.ts; both are tested against
// testdata/reconcile. The server's schemas are strict, so a field added here
// makes it refuse the frame.
//
// No frame here may have a field named "id": readPump runs any frame with a
// non-empty id as a command. Only the re-send has one, because it is a
// command: the original frame plus Command.RedeliveryOf.

const (
	// CommandReconcileCapability is advertised in the server's connected
	// message. A server without it answers a hello with INVALID_MESSAGE, so
	// none may be sent.
	CommandReconcileCapability = "command_reconcile_v1"

	// AgentSessionHeader names the agent's session (a UUID) on the WebSocket
	// upgrade and on every heartbeat.
	AgentSessionHeader = "X-Breeze-Agent-Session"

	ReconcileProtocol = 1

	ReconcileHelloType   = "reconcile_hello"
	ReconcileRequestType = "reconcile_request"
	ReconcileAnswerType  = "reconcile_answer"

	ReconcileCommandsPerRequest = 100
	// The server sends at most ReconcileRequestsPerWindow requests on a connection
	// in any ReconcileRequestWindow. What the agent takes is reconcileRequestsTaken.
	ReconcileRequestsPerWindow = 5
	ReconcileRequestWindow     = 5 * time.Minute
	ReconcileAnswerTTL         = 30 * time.Second
	// ReconcileInFlightWindow: a command delivered more recently than this may
	// still be in flight, so the server does not ask about it.
	ReconcileInFlightWindow        = 45 * time.Second
	ReconcileLostHeartbeatAskAfter = 2 * time.Minute
	ReconcileLineageSessions       = 256
)

// ReconcileHello offers reconcile on this connection.
type ReconcileHello struct {
	Type     string `json:"type"`
	Protocol int    `json:"protocol"`
	// StoreID is 128 random bits in hex, with or without UUID dashes.
	StoreID   string `json:"storeId"`
	SessionID string `json:"sessionId"`
	// Lineage is SessionID plus the sessions that opened this store in the
	// last 7 days, newest last, at most ReconcileLineageSessions in total: the
	// server refuses a hello with more, or without SessionID.
	Lineage []string `json:"lineage"`
	// Degraded is true while the store cannot write.
	Degraded bool `json:"degraded"`
}

// ReconcileRequest asks what became of commands the server handed over.
type ReconcileRequest struct {
	Type      string                 `json:"type"`
	RequestID string                 `json:"requestId"`
	Commands  []ReconcileRequestItem `json:"commands"`
}

type ReconcileRequestItem struct {
	ID   string `json:"id"`
	Type string `json:"type"`
}

// ReconcileState is what the agent's store says about one command id.
type ReconcileState string

const (
	ReconcileRunning       ReconcileState = "running"
	ReconcileFinished      ReconcileState = "finished"
	ReconcileNeverAccepted ReconcileState = "never_accepted"
	ReconcileIndeterminate ReconcileState = "indeterminate"
)

// ReconcileAnswer never carries a result: a finished command's result is
// replayed as an ordinary command_result.
type ReconcileAnswer struct {
	Type      string `json:"type"`
	RequestID string `json:"requestId"`
	StoreID   string `json:"storeId"`
	// Answers must be non-nil (the server refuses null) and name each id once.
	Answers []ReconcileAnswerItem `json:"answers"`
}

type ReconcileAnswerItem struct {
	ID    string         `json:"id"`
	State ReconcileState `json:"state"`
}
