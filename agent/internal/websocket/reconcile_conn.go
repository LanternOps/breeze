package websocket

import (
	"encoding/json"
	"errors"
	"slices"
	"sync/atomic"
	"time"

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
	// storeID is set on the read pump before the first request is handed on, and
	// never again.
	storeID string
	// owesHello: the hello said that the store cannot write, so one more may say
	// that it can.
	owesHello atomic.Bool
	// These belong to the read pump: when the requests of the last window arrived,
	// oldest first, and whether the last one was refused.
	arrivals []time.Time
	refusing bool
}

// reconcileRequestsTaken is how many requests the agent takes in a window: all
// that a server can send in two. The network can hold a window's requests back
// and deliver them with the next ones, and those of a server that keeps to its
// limit must not be refused: it asks about a command once.
const reconcileRequestsTaken = 2 * ReconcileRequestsPerWindow

// takes notes the arrival of a request, and reports whether it is within the
// limit. One that is not does not count towards it.
func (r *ReconcileConn) takes(now time.Time) bool {
	r.arrivals = slices.DeleteFunc(r.arrivals, func(at time.Time) bool { return now.Sub(at) >= ReconcileRequestWindow })
	if len(r.arrivals) >= reconcileRequestsTaken {
		if !r.refusing {
			log.Warn("ignoring reconcile requests over the limit", "limit", reconcileRequestsTaken, "window", ReconcileRequestWindow.String())
		}
		r.refusing = true
		return false
	}
	r.refusing = false
	r.arrivals = append(r.arrivals, now)
	return true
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

// OwesHello: the hello said that the store cannot write, and none has said since
// that it can.
func (r *ReconcileConn) OwesHello() bool { return r.owesHello.Load() }

// Ended closes when nothing is read from the connection any more.
func (r *ReconcileConn) Ended() <-chan struct{} { return r.ended }

// SendHello offers reconcile. The first hello of a connection is sent from
// OnReconcileOffered. The server takes no second one, except after one that said
// that the store cannot write: then the same store may say, from any goroutine,
// that it can (#15086). It never waits.
func (r *ReconcileConn) SendHello(hello ReconcileHello) error {
	again := r.storeID != ""
	if again && (hello.Degraded || hello.StoreID != r.storeID || !r.owesHello.CompareAndSwap(true, false)) {
		return errors.New("this connection has had its hello")
	}
	hello.Type, hello.Protocol = ReconcileHelloType, ReconcileProtocol
	if err := r.send(hello); err != nil {
		if again {
			r.owesHello.Store(true)
		}
		return err
	}
	if !again {
		r.storeID = hello.StoreID
		r.owesHello.Store(hello.Degraded)
	}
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
	took := r.takes(time.Now())
	switch {
	case r.storeID == "" || c.OnReconcileRequest == nil:
		log.Debug("ignoring a reconcile request: this connection has sent no hello")
		return
	case !took:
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
