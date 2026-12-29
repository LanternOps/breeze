package websocket

import (
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// A written piece of tunnel data is not a delivered one: the operating system
// takes it also when the connection is already dead. The data of such a tunnel
// has a gap after the reconnect, which breaks the protocol inside (#15184).
//
// So the server confirms what it got. After a piece a ping goes out with the
// number of the last piece written. Its pong comes back in order, so it says
// that this piece and all before it have arrived. One such ping is under way at
// a time, however many pieces there are. When the connection ends, the tunnels
// with a piece that was not confirmed end too. An idle tunnel goes on.
const confirmPingPrefix = "tunnel-data-"

// unconfirmedData is kept under streamLanes.mu.
type unconfirmedData struct {
	// written numbers the pieces. It goes on over connections, so a late pong of
	// an earlier one confirms nothing.
	written uint64
	// last is the number of each tunnel's last piece that was not confirmed.
	last map[string]uint64
	// asked is the number in the ping under way, or 0.
	asked uint64
}

// tunnelPieceWritten notes a piece the connection took.
func (c *Client) tunnelPieceWritten(id string) {
	s := &c.streams
	s.mu.Lock()
	defer s.mu.Unlock()
	if output := s.output[id]; output != nil && len(output.closes) > 0 {
		return // the device side has closed it, and the report of that is on its way
	}
	u := &s.unconfirmed
	u.written++
	if u.last == nil {
		u.last = make(map[string]uint64)
	}
	u.last[id] = u.written
	c.askConfirmation()
}

// askConfirmation has pingPump send a ping. Never blocks.
func (c *Client) askConfirmation() {
	select {
	case c.confirmChan <- struct{}{}:
	default:
	}
}

// sendConfirmPing asks for the pieces written so far, unless a ping is under way
// or nothing waits for one.
func (c *Client) sendConfirmPing(conn *websocket.Conn) error {
	s := &c.streams
	s.mu.Lock()
	u := &s.unconfirmed
	if u.asked != 0 || len(u.last) == 0 {
		s.mu.Unlock()
		return nil
	}
	u.asked = u.written
	number := u.asked
	s.mu.Unlock()
	return conn.WriteControl(websocket.PingMessage,
		[]byte(confirmPingPrefix+strconv.FormatUint(number, 10)), time.Now().Add(writeWait))
}

// handlePong takes the confirmation out of a pong. Other pongs say nothing here.
func (c *Client) handlePong(data string) {
	text, ok := strings.CutPrefix(data, confirmPingPrefix)
	if !ok {
		return
	}
	number, err := strconv.ParseUint(text, 10, 64)
	if err != nil {
		return
	}
	s := &c.streams
	s.mu.Lock()
	defer s.mu.Unlock()
	u := &s.unconfirmed
	if number != u.asked {
		return
	}
	u.asked = 0
	for id, last := range u.last {
		if last <= number {
			delete(u.last, id)
		}
	}
	if len(u.last) > 0 {
		c.askConfirmation()
	}
}

// endUnconfirmedTunnels ends the tunnels whose data may not have arrived. Called
// when a connection has ended and its write pump is done.
func (c *Client) endUnconfirmedTunnels() {
	s := &c.streams
	s.mu.Lock()
	unconfirmed := s.unconfirmed.last
	s.unconfirmed.last, s.unconfirmed.asked = nil, 0
	s.mu.Unlock()
	for id := range unconfirmed {
		c.endTunnel(id, "the connection to the server was lost")
	}
}
