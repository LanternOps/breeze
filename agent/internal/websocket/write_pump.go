package websocket

import (
	"fmt"
	"strings"
	"time"

	"github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/observability"
)

const (
	tunnelDataFrame   = 0x03
	tunnelFrameHeader = 1 + 36 // the type and the tunnel id

	// TunnelClosedPrefix, with the tunnel's id after it, is the command id of the
	// result that tells the server that a tunnel has ended. Such a result goes out
	// after the last data of its tunnel.
	TunnelClosedPrefix = "tun-closed-"

	// maxTextRun is how much text goes out while binary data waits: a message
	// counts once, and once more for each full textUnit of its size. Then one
	// binary frame goes, so that a steady flow of text cannot hold up a tunnel.
	maxTextRun = 16
	textUnit   = 4 << 10
)

// outbound is one message for the write pump: one of text, bound, result and
// binary. terminal says that text is terminal output.
type outbound struct {
	text     []byte
	bound    *boundFrame
	result   *outboundResult
	binary   []byte
	terminal bool
}

// turns is whose turn it is.
type turns struct {
	textRun int // text written since the last binary frame, see maxTextRun
	owed    int // bytes of other text that may go before the next terminal message
}

func (t *turns) count(out outbound) {
	var size int
	switch {
	case out.binary != nil:
		t.textRun = 0
		return
	case out.bound != nil:
		size = len(out.bound.data)
	case out.result != nil:
		size = len(out.result.data)
	default:
		size = len(out.text)
	}
	t.textRun += 1 + size/textUnit
	if out.terminal {
		t.owed = size
	} else {
		t.owed -= size
	}
}

// writePump writes everything but the pings (pingPump) and the close frame of
// Stop: gorilla allows one writer of data messages.
func (c *Client) writePump(done <-chan struct{}, exited chan<- struct{}) {
	defer observability.Recoverer("websocket.writePump")
	defer close(exited)

	var t turns
	for {
		out, ok := c.nextOutbound(done, &t)
		if !ok || !c.writeOutbound(out) {
			return
		}
		t.count(out)
	}
}

// pingPeriod leaves a ping and its pong the last tenth of the read deadline.
func pingPeriod(pongWait time.Duration) time.Duration { return pongWait * 9 / 10 }

// pingPump keeps the connection alive. It is apart from the write pump, because
// a ping that waits for a large message on a slow uplink comes too late for the
// read deadline. gorilla writes a message of a client in fragments of 4 KiB, and
// WriteControl, which may run beside a writer, takes its turn between two of them.
//
// It ends with the write pump: without one nothing goes out, and pings would keep
// a dead connection open.
func (c *Client) pingPump(conn *websocket.Conn, done, writerExited <-chan struct{}) {
	defer observability.Recoverer("websocket.pingPump")
	ticker := time.NewTicker(pingPeriod(c.pongWait))
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-writerExited:
			return
		case <-c.done:
			return
		case <-ticker.C:
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeWait)); err != nil {
				return // no pong comes, so the read deadline ends the connection
			}
		}
	}
}

// nextOutbound waits for the next message. Text goes before binary data, except
// after a run of maxTextRun. Terminal output goes before other text, but then lets
// as many bytes of other text go as it had: on a slow uplink a flood has its next
// message ready every time. It reports false when the pump is to end.
func (c *Client) nextOutbound(done <-chan struct{}, t *turns) (outbound, bool) {
	select {
	case <-done:
		return outbound{}, false
	case <-c.done:
		return outbound{}, false
	default:
	}

	if t.textRun >= maxTextRun {
		t.textRun = 0
		select {
		case frame := <-c.binaryFrameChan:
			return outbound{binary: frame}, true
		default:
		}
	}

	var wait time.Duration
	if t.owed <= 0 {
		id, output, again := c.terminals.take(time.Now())
		if output != nil {
			return outbound{text: c.terminalMessage(id, output), terminal: true}, true
		}
		wait = again
	}
	select {
	case message := <-c.sendChan:
		return outbound{text: message}, true
	case frame := <-c.boundChan:
		return outbound{bound: &frame}, true
	case res := <-c.resultChan:
		return outbound{result: &res}, true
	default:
	}
	if t.owed > 0 { // nothing else waits
		t.owed = 0
		return c.nextOutbound(done, t)
	}

	wake, turn := c.terminals.wake, (<-chan time.Time)(nil)
	if wait > 0 {
		wake = nil // more output does not make the turn come sooner
		timer := time.NewTimer(wait)
		defer timer.Stop()
		turn = timer.C
	}
	select {
	case <-done:
		return outbound{}, false
	case <-c.done:
		return outbound{}, false
	case <-turn:
		return c.nextOutbound(done, t)
	case <-wake:
		return c.nextOutbound(done, t)
	case message := <-c.sendChan:
		return outbound{text: message}, true
	case frame := <-c.boundChan:
		return outbound{bound: &frame}, true
	case res := <-c.resultChan:
		return outbound{result: &res}, true
	case frame := <-c.binaryFrameChan:
		return outbound{binary: frame}, true
	}
}

// writeOutbound writes one message, and reports false when the pump is to end.
func (c *Client) writeOutbound(out outbound) bool {
	c.connMu.RLock()
	conn := c.conn
	c.connMu.RUnlock()

	switch {
	case out.result != nil:
		return c.writeResult(conn, *out.result)
	case out.binary != nil:
		return c.writeBinary(conn, out.binary)
	case out.bound != nil:
		if conn == nil || conn != out.bound.conn {
			log.Info("dropping a reconcile frame: its connection ended before it was written")
			return true // it means nothing on another one
		}
		if err := writeMessage(conn, websocket.TextMessage, out.bound.data, writeWait); err != nil {
			log.Warn("reconcile write error", "error", err.Error())
			return false
		}
	case conn != nil:
		if err := writeMessage(conn, websocket.TextMessage, out.text, writeWaitFor(len(out.text))); err != nil {
			log.Warn("write error", "error", err.Error())
			return false
		}
	}
	return true
}

func writeMessage(conn *websocket.Conn, messageType int, data []byte, wait time.Duration) error {
	_ = conn.SetWriteDeadline(time.Now().Add(wait))
	return conn.WriteMessage(messageType, data)
}

func (c *Client) writeResult(conn *websocket.Conn, res outboundResult) bool {
	c.resends.dequeued(res.result.CommandID, res.storedGen, conn != nil)
	if conn == nil {
		// Teardown gap: no live connection to write to. Hand the result
		// back to the outbox owner so the next reconnect re-delivers it
		// rather than dropping it silently. (FIX 3)
		c.preserveUnattended(res.result)
		return true
	}
	if err := writeMessage(conn, websocket.TextMessage, res.data, writeWait); err != nil {
		log.Warn("result write error", "commandId", res.result.CommandID, "error", err.Error())
		// The write failed with the frame in flight; preserve the result
		// before the pump exits so the reconnect flush re-delivers it,
		// instead of losing a terminal result on a WS blip. (FIX 3)
		// Not waited for: the reconnect waits for this pump.
		c.preserveUnattended(res.result)
		return false
	}
	return true
}

// writeWaitFor is writeWait for each 32 KiB, so that a larger message needs no
// faster uplink than several small ones.
func writeWaitFor(size int) time.Duration {
	const perWait = 32 << 10
	return writeWait * time.Duration(1+size/perWait)
}

// binaryWriteWait is how long the write of a frame may take. A desktop picture
// gets writeWait.
func binaryWriteWait(frame []byte) time.Duration {
	if len(frame) == 0 || frame[0] != tunnelDataFrame {
		return writeWait
	}
	return writeWaitFor(len(frame) - tunnelFrameHeader - 1)
}

// writeBinary writes a desktop picture or a piece of a tunnel's data. A picture
// that does not go out is dropped: the next one replaces it. A tunnel ends with
// the first piece that does not go out: what follows a gap is of no use.
func (c *Client) writeBinary(conn *websocket.Conn, frame []byte) bool {
	tunnelID := tunnelOfFrame(frame)
	if tunnelID != "" {
		defer c.tunnelPieceDone(tunnelID)
		if c.tunnelEnded(tunnelID) {
			return true
		}
	}

	var err error
	if conn != nil {
		err = writeMessage(conn, websocket.BinaryMessage, frame, binaryWriteWait(frame))
	}
	if tunnelID != "" && (conn == nil || err != nil) {
		c.endTunnel(tunnelID, "the connection to the server was lost")
	}
	if err != nil {
		log.Warn("binary write error", "error", err.Error())
		return false
	}
	return true
}

// tunnelOfFrame returns the id of the tunnel whose data a binary frame carries,
// or "".
func tunnelOfFrame(frame []byte) string {
	if len(frame) < tunnelFrameHeader || frame[0] != tunnelDataFrame {
		return ""
	}
	return strings.TrimRight(string(frame[1:tunnelFrameHeader]), "\x00")
}

// tunnelOutput is what of a tunnel is on its way to the server.
type tunnelOutput struct {
	// pieces counts those in binaryFrameChan, waiting for room in it, or being
	// written.
	pieces int
	// closes are the results that report the tunnel's end. They wait here for the
	// last piece: resultChan would let them overtake it.
	closes []outboundResult
}

func (c *Client) tunnelEnded(id string) bool {
	s := &c.streams
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ended := s.endedTunnels[id]
	return ended
}

// tunnelPieceComes counts a piece that is about to be queued. It reports false
// when the tunnel has ended; the piece must not be queued then.
func (c *Client) tunnelPieceComes(id string) bool {
	s := &c.streams
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ended := s.endedTunnels[id]; ended {
		return false
	}
	if s.output == nil {
		s.output = make(map[string]*tunnelOutput)
	}
	if s.output[id] == nil {
		s.output[id] = &tunnelOutput{}
	}
	s.output[id].pieces++
	return true
}

// tunnelPieceDone notes that a counted piece was written, or never will be. After
// the last one the report of the tunnel's end goes the way of every other result.
func (c *Client) tunnelPieceDone(id string) {
	c.stopMu.RLock() // as in sendResult
	defer c.stopMu.RUnlock()
	s := &c.streams
	s.mu.Lock()
	defer s.mu.Unlock()
	output := s.output[id]
	if output == nil {
		return
	}
	if output.pieces--; output.pieces > 0 {
		return
	}
	delete(s.output, id)
	for _, res := range output.closes {
		if err := c.queueResultLocked(res); err != nil {
			c.resends.dequeued(res.result.CommandID, res.storedGen, false)
			c.preserveUnattended(res.result)
		}
	}
}

// holdTunnelClose keeps the report of a tunnel's end until the tunnel's last
// piece is out. It reports false for any other result, and when no piece is on
// its way. The caller holds stopMu for reading and has seen that the client runs.
func (c *Client) holdTunnelClose(res outboundResult) bool {
	id, ok := strings.CutPrefix(res.result.CommandID, TunnelClosedPrefix)
	if !ok {
		return false
	}
	s := &c.streams
	s.mu.Lock()
	defer s.mu.Unlock()
	output := s.output[id]
	if output == nil {
		return false
	}
	output.closes = append(output.closes, res)
	return true
}

// takeHeldCloses returns the reports that still wait for their tunnel's data, for
// Stop: none of it goes out any more.
func (c *Client) takeHeldCloses() []outboundResult {
	s := &c.streams
	s.mu.Lock()
	defer s.mu.Unlock()
	var held []outboundResult
	for _, output := range s.output {
		held = append(held, output.closes...)
		output.closes = nil
	}
	return held
}

// queueResultLocked hands a result to the write pump, without waiting. The caller
// holds stopMu for reading.
func (c *Client) queueResultLocked(res outboundResult) error {
	// Checked first: with buffer space free, the select below picks between a
	// ready send and a closed done at random, and a result accepted into the
	// channel of a stopped client is never written — while SendResult reports
	// success, so the caller never falls back to the outbox.
	select {
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
	}
	select {
	case c.resultChan <- res:
		return nil
	case <-c.done:
		return fmt.Errorf("client is stopped")
	default:
		return fmt.Errorf("send channel is full")
	}
}
