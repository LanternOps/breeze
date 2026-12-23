package websocket

import (
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

// ReconcileConn is one connection on which the server offered command reconcile.
// An exchange belongs to it from the hello to the last answer: the server matches
// an answer only with a request it sent on the same connection, and under the
// store the hello named. So these frames are written to this connection or not at
// all; anything else in the client may move to the next one.
type ReconcileConn struct {
	client  *Client
	conn    *websocket.Conn
	session string
	ended   chan struct{}
	// Both belong to the read pump. storeID is set before the first request is
	// handed on, and never again.
	storeID  string
	requests int
}

var (
	// ErrReconcileConnOver: the connection has ended.
	ErrReconcileConnOver = errors.New("the connection of this reconcile exchange is over")
	errReconcileBacklog  = errors.New("earlier reconcile frames are not written yet")
)

// Session is the agent session the connection was opened under, "" for none.
func (r *ReconcileConn) Session() string { return r.session }

// StoreID is the store that the hello named.
func (r *ReconcileConn) StoreID() string { return r.storeID }

// Ended closes when nothing is read from the connection any more.
func (r *ReconcileConn) Ended() <-chan struct{} { return r.ended }

// SendHello offers reconcile. The server takes one hello for a connection, so a
// second one is not sent. Call it from OnReconcileOffered only. It never waits.
func (r *ReconcileConn) SendHello(hello ReconcileHello) error {
	if r.storeID != "" {
		return errors.New("this connection has had its hello")
	}
	hello.Type, hello.Protocol = ReconcileHelloType, ReconcileProtocol
	if err := r.send(hello); err != nil {
		return err
	}
	r.storeID = hello.StoreID
	return nil
}

// SendAnswer sends the answer to a request of this connection. It never waits.
func (r *ReconcileConn) SendAnswer(answer ReconcileAnswer) error {
	answer.Type = ReconcileAnswerType
	return r.send(answer)
}

// boundFrame is a frame for one connection.
type boundFrame struct {
	conn *websocket.Conn
	data []byte
}

func (r *ReconcileConn) send(frame any) error {
	data, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	select {
	case <-r.ended:
		return ErrReconcileConnOver
	default:
	}
	select {
	case r.client.boundChan <- boundFrame{r.conn, data}:
		return nil
	default:
		return errReconcileBacklog
	}
}

// handleReconcileRequest hands a request on. Nobody on the read pump may wait for
// the disk, which an answer does. A request the server cannot have meant (before
// the hello, one too many, over the size it may have) gets no answer: an answer
// gives commands up.
func (c *Client) handleReconcileRequest(raw []byte, r *ReconcileConn) {
	r.requests++
	switch {
	case r.storeID == "" || c.OnReconcileRequest == nil:
		log.Debug("ignoring a reconcile request: this connection has sent no hello")
		return
	case r.requests > ReconcileRequestsPerConnection:
		if r.requests == ReconcileRequestsPerConnection+1 {
			log.Warn("ignoring reconcile requests over the limit of a connection", "limit", ReconcileRequestsPerConnection)
		}
		return
	}
	var req ReconcileRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		log.Warn("ignoring a malformed reconcile request", "error", err.Error())
		return
	}
	if n := len(req.Commands); n == 0 || n > ReconcileCommandsPerRequest || len(req.RequestID) != 36 || uuid.Validate(req.RequestID) != nil {
		log.Warn("ignoring a malformed reconcile request", "commands", n, "limit", ReconcileCommandsPerRequest)
		return
	}
	c.OnReconcileRequest(r, req)
}
