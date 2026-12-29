package websocket

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/observability"
)

// Input events and tunnel bytes are ordered streams that arrive as one command
// per event or piece (#15000, #15021). Each desktop session and each tunnel has
// a lane: a queue with one goroutine, which exists only while it has work. So
//   - commands of one stream run in arrival order, one at a time;
//   - a stuck stream holds up neither another one, nor a terminal (which keeps
//     its own lane, orderedCmdChan), nor the read pump: adding to a lane never
//     waits;
//   - there is no lane to forget when a session or tunnel ends.
//
// The commands that end a stream do not queue in it. They run on a goroutine of
// their own, like every other command, and take the lane down with them.
const (
	// maxStreamLanes bounds the streams that have work at the same moment.
	maxStreamLanes = 64
	// A full tunnel lane ends its tunnel: a byte stream with a gap is broken.
	maxTunnelQueued      = 2048
	maxTunnelQueuedBytes = 32 << 20
	// The API sends at most 60 events a second, so this is a minute of input
	// the device did not take. Releases are kept a little beyond it, so that no
	// key stays down.
	maxDesktopQueued        = 4096
	maxDesktopExtraReleases = 256
	// maxEndedTunnels bounds the ended tunnels whose late data is recognised.
	maxEndedTunnels = 256
	// streamFailureLogEvery is how often failures of one command type are logged.
	streamFailureLogEvery = 10 * time.Second
)

// maxDesktopInputAge is how old input may get in a lane. A click that lands late
// hits whatever is under the pointer by then, which is worse than a lost click.
const maxDesktopInputAge = 2 * time.Second

// tunnelCloseGrace is how long tunnel_close waits for the pieces that arrived
// before it. A stuck lane is passed after that.
var tunnelCloseGrace = time.Second

const (
	cmdTunnelOpen        = "tunnel_open"
	cmdTunnelData        = "tunnel_data"
	cmdTunnelClose       = "tunnel_close"
	cmdDesktopInput      = "desktop_input"
	cmdDesktopStreamStop = "desktop_stream_stop"
	cmdStopDesktop       = "stop_desktop"
)

type laneItem struct {
	cmd     Command
	arrived time.Time
}

type streamLane struct {
	key   string
	queue []laneItem
	bytes int
	// staleBefore is set when a handler returns that was stuck: input that
	// arrived before it is skipped. Decided then and not key by key, or a run of
	// keys would lose every second one.
	staleBefore time.Time
	// refusing: a desktop lane was full. Until it is empty again it takes
	// releases only, so that no fragments of the input are typed.
	refusing bool
	// ended: nothing queued runs any more. The lane has left the map; its
	// goroutine may still be inside a handler.
	ended bool
	// idle closes when the goroutine is done.
	idle chan struct{}
}

type streamLanes struct {
	mu           sync.Mutex
	lanes        map[string]*streamLane
	endedTunnels map[string]struct{}
	endedOrder   []string
	failures     streamFailureLog
	pieceLogs    logging.RepeatLimit
	// output is there for each tunnel with data on its way to the server.
	output map[string]*tunnelOutput
	// unconfirmed is the tunnel data the server did not confirm (tunnel_confirm.go).
	unconfirmed unconfirmedData
	// clock is replaced by tests.
	clock func() time.Time
}

func (s *streamLanes) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.lanes)
}

func (s *streamLanes) now() time.Time {
	if s.clock != nil {
		return s.clock()
	}
	return time.Now()
}

// tooLate reports whether an input event waited so long that it is skipped. A
// release never is. A key is only skipped when a stuck handler held it up:
// without one, a long line is a paste on a slow device, and stays whole. The
// caller holds mu.
func (s *streamLanes) tooLate(lane *streamLane, item laneItem) bool {
	eventType := inputEventType(item.cmd)
	if item.cmd.Type != cmdDesktopInput || isReleaseEvent(eventType) ||
		s.now().Sub(item.arrived) <= maxDesktopInputAge {
		return false
	}
	return isPointerPress(eventType) || item.arrived.Before(lane.staleBefore)
}

// end takes the lane out of use. The caller holds mu.
func (s *streamLanes) end(lane *streamLane) {
	if lane == nil {
		return
	}
	lane.ended, lane.queue = true, nil
	if s.lanes[lane.key] == lane {
		delete(s.lanes, lane.key)
	}
}

// markTunnelEnded reports whether the tunnel was not marked before. The caller
// holds mu.
func (s *streamLanes) markTunnelEnded(id string) bool {
	if _, ok := s.endedTunnels[id]; ok {
		return false
	}
	if s.endedTunnels == nil {
		s.endedTunnels = make(map[string]struct{})
	}
	if len(s.endedOrder) >= maxEndedTunnels {
		delete(s.endedTunnels, s.endedOrder[0])
		s.endedOrder = s.endedOrder[1:]
	}
	s.endedTunnels[id] = struct{}{}
	s.endedOrder = append(s.endedOrder, id)
	return true
}

func payloadString(cmd Command, key string) string {
	value, _ := cmd.Payload[key].(string)
	return value
}

func tunnelLaneKey(id string) string  { return "tunnel:" + id }
func desktopLaneKey(id string) string { return "desktop:" + id }

// dispatchStreamCommand takes the commands of ordered streams, and those that
// end one. It reports false for any other command. It never blocks: it runs on
// the read pump.
func (c *Client) dispatchStreamCommand(cmd Command) bool {
	switch cmd.Type {
	case cmdTunnelOpen, cmdTunnelData:
		c.queueTunnelCommand(cmd, payloadString(cmd, "tunnelId"))
	case cmdDesktopInput:
		c.queueDesktopInput(cmd, payloadString(cmd, "sessionId"))
	case cmdTunnelClose:
		c.closeTunnelPastLane(cmd, payloadString(cmd, "tunnelId"))
	case cmdDesktopStreamStop, cmdStopDesktop:
		// Input must not go on after the stop; ending the session releases
		// what is still pressed.
		c.streams.mu.Lock()
		c.streams.end(c.streams.lanes[desktopLaneKey(payloadString(cmd, "sessionId"))])
		c.streams.mu.Unlock()
		go c.processCommand(cmd)
	default:
		return false
	}
	return true
}

func (c *Client) queueTunnelCommand(cmd Command, id string) {
	if data, ok := cmd.Payload["data"].(string); ok && data == "" && cmd.Type == cmdTunnelData {
		return // an empty frame of the viewer: nothing to deliver, so no gap
	}
	size := len(payloadString(cmd, "data"))
	s := &c.streams
	s.mu.Lock()
	if cmd.Type == cmdTunnelOpen {
		delete(s.endedTunnels, id)
	} else if _, ended := s.endedTunnels[id]; ended {
		s.mu.Unlock()
		c.noteStreamFailure(cmd, "the tunnel has ended")
		return
	}
	lane := c.laneLocked(tunnelLaneKey(id))
	if lane == nil || len(lane.queue) >= maxTunnelQueued || lane.bytes+size > maxTunnelQueuedBytes {
		s.mu.Unlock()
		if cmd.Type == cmdTunnelOpen {
			// Needs its answer, and has nothing to be in order with yet.
			go c.processCommand(cmd)
			return
		}
		c.endTunnel(id, "too much data is waiting for the target")
		return
	}
	lane.queue = append(lane.queue, laneItem{cmd, s.now()})
	lane.bytes += size
	s.mu.Unlock()
}

func (c *Client) queueDesktopInput(cmd Command, id string) {
	s := &c.streams
	s.mu.Lock()
	refused := false
	lane := c.laneLocked(desktopLaneKey(id))
	switch eventType := inputEventType(cmd); {
	case lane == nil:
		refused = true
	case !lane.refusing && len(lane.queue) > 0 && isMoveEvent(eventType) &&
		isMoveEvent(inputEventType(lane.queue[len(lane.queue)-1].cmd)):
		lane.queue[len(lane.queue)-1] = laneItem{cmd, s.now()} // only the newest position matters
	default:
		lane.refusing = lane.refusing || len(lane.queue) >= maxDesktopQueued
		refused = lane.refusing &&
			(!isReleaseEvent(eventType) || len(lane.queue) >= maxDesktopQueued+maxDesktopExtraReleases)
		if !refused {
			lane.queue = append(lane.queue, laneItem{cmd, s.now()})
		}
	}
	s.mu.Unlock()
	if refused {
		c.noteStreamFailure(cmd, "too much input is waiting")
	}
}

// laneLocked returns the lane for key, started if need be, or nil when there
// are too many. The caller holds mu until it has queued something: a new lane's
// goroutine ends as soon as it finds nothing to do.
func (c *Client) laneLocked(key string) *streamLane {
	s := &c.streams
	if lane := s.lanes[key]; lane != nil {
		return lane
	}
	if len(s.lanes) >= maxStreamLanes {
		return nil
	}
	if s.lanes == nil {
		s.lanes = make(map[string]*streamLane)
	}
	lane := &streamLane{key: key, idle: make(chan struct{})}
	s.lanes[key] = lane
	go c.runLane(lane)
	return lane
}

// endDesktopInput drops the desktop input that still waits in its lanes, after
// the connection it came over was lost: its releases may never arrive. It
// returns the sessions whose input is still being handled, each with a channel
// that closes when that is through.
func (c *Client) endDesktopInput() map[string]<-chan struct{} {
	s := &c.streams
	underWay := make(map[string]<-chan struct{})
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, lane := range s.lanes {
		if id, ok := strings.CutPrefix(key, desktopLaneKey("")); ok {
			s.end(lane)
			underWay[id] = lane.idle
		}
	}
	return underWay
}

func (c *Client) runLane(lane *streamLane) {
	defer close(lane.idle)
	for {
		s := &c.streams
		s.mu.Lock()
		if len(lane.queue) == 0 || c.stopped() {
			s.end(lane)
			s.mu.Unlock()
			return
		}
		item := lane.queue[0]
		lane.queue[0] = laneItem{} // let go of the payload
		lane.queue = lane.queue[1:]
		lane.bytes -= len(payloadString(item.cmd, "data"))
		tooLate, started := s.tooLate(lane, item), s.now()
		s.mu.Unlock()
		if tooLate {
			c.noteStreamFailure(item.cmd, "skipped: it waited too long")
			continue
		}
		c.runInLane(lane, item.cmd)
		s.mu.Lock()
		if now := s.now(); now.Sub(started) > maxDesktopInputAge {
			lane.staleBefore = now.Add(-maxDesktopInputAge)
		}
		s.mu.Unlock()
	}
}

func (c *Client) runInLane(lane *streamLane, cmd Command) {
	ended := func() bool {
		c.streams.mu.Lock()
		defer c.streams.mu.Unlock()
		return lane.ended
	}

	if cmd.Type == cmdTunnelOpen {
		c.processCommand(cmd)
		if ended() {
			// Closed while it was being opened: that close found nothing to close.
			c.closeTunnel(payloadString(cmd, "tunnelId"))
		}
		return
	}

	result := c.runUnanswered(cmd)
	switch {
	case result.Status == "completed" || ended():
		// Done, or the stream was ended under it, and that has been dealt with.
	case result.Status == "duplicate":
		// An API that names two pieces of one millisecond alike. The second is
		// lost, as it always was; ending the tunnel would make that worse.
		c.noteStreamFailure(cmd, "not run: its command id was used before")
	case cmd.Type == cmdTunnelData:
		c.endTunnel(payloadString(cmd, "tunnelId"), result.Error)
	default:
		c.noteStreamFailure(cmd, result.Error)
	}
}

// runUnanswered runs a command whose result stays here. The server gets no
// answer to desktop_input and tunnel_data: there is one such command per
// keystroke or piece of data, no API version acts on their results, and a burst
// of answers spent the message budget of the agent's connection. The caller
// logs failures instead. A panic counts as a failure.
func (c *Client) runUnanswered(cmd Command) (result CommandResult) {
	result = CommandResult{Status: "failed", Error: "the handler panicked"}
	defer observability.Recoverer("websocket.streamCommand")
	c.logUnanswered(cmd)
	return c.cmdHandler(cmd)
}

// logUnanswered notes a command that runUnanswered runs. tunnel_data is one
// command per piece of a byte stream, so it is noted once per tunnel every 10
// seconds.
func (c *Client) logUnanswered(cmd Command) {
	if cmd.Type != cmdTunnelData {
		log.Debug("dispatching command", "commandId", cmd.ID, "commandType", cmd.Type)
		return
	}
	id := payloadString(cmd, "tunnelId")
	if write, held := c.streams.pieceLogs.Allow(id); write {
		log.Debug("dispatching command", "commandId", cmd.ID, "commandType", cmd.Type,
			"tunnelId", id, "moreSinceLastReport", held)
	}
}

// closeTunnelPastLane runs a tunnel_close. No data is taken for the tunnel from
// now on; what arrived before gets a moment to go out.
func (c *Client) closeTunnelPastLane(cmd Command, id string) {
	s := &c.streams
	s.mu.Lock()
	s.markTunnelEnded(id)
	lane := s.lanes[tunnelLaneKey(id)]
	s.mu.Unlock()
	go func() {
		if lane != nil {
			timer := time.NewTimer(tunnelCloseGrace)
			defer timer.Stop()
			select {
			case <-lane.idle:
			case <-c.done:
			case <-timer.C:
				log.Warn("closing a tunnel whose data does not go out", "tunnelId", id)
			}
			s.mu.Lock()
			// It may be idle, and gone, already.
			s.end(lane)
			s.mu.Unlock()
		}
		c.processCommand(cmd)
	}()
}

// endTunnel ends a tunnel because a piece of its stream was not delivered: what
// follows a gap is garbage to the protocol inside. The server is told with the
// same message as for a tunnel the device side closed. Never blocks.
func (c *Client) endTunnel(id, reason string) {
	if id == "" {
		c.noteStreamFailure(Command{Type: cmdTunnelData}, "no tunnel id: "+reason)
		return
	}
	s := &c.streams
	s.mu.Lock()
	s.end(s.lanes[tunnelLaneKey(id)])
	first := s.markTunnelEnded(id)
	s.mu.Unlock()
	if !first {
		return
	}
	log.Warn("ending a tunnel: data could not be delivered", "tunnelId", id, "error", reason)
	closed := CommandResult{
		Type:      "command_result",
		CommandID: TunnelClosedPrefix + id,
		Status:    "completed",
		Error:     "tunnel data could not be delivered: " + reason,
	}
	if err := c.SendResult(closed); err != nil {
		log.Warn("could not queue a tunnel's close; handing it to the outbox", "tunnelId", id, "error", err.Error())
		c.preserveUnattended(closed)
	}
	go c.closeTunnel(id)
}

// closeTunnel has the owner close a tunnel without a tunnel_close from the
// server, and so without an answer.
func (c *Client) closeTunnel(id string) {
	result := c.runUnanswered(Command{
		// Not an id the server uses, and new each time: an id runs once.
		ID:      fmt.Sprintf("agent-tun-close-%s-%d", id, time.Now().UnixNano()),
		Type:    cmdTunnelClose,
		Payload: map[string]any{"tunnelId": id},
	})
	if result.Status != "completed" {
		log.Error("could not close a tunnel", "tunnelId", id, "error", result.Error)
	}
}

func inputEventType(cmd Command) string {
	event, _ := cmd.Payload["event"].(map[string]any)
	eventType, _ := event["type"].(string)
	return eventType
}

func isMoveEvent(eventType string) bool {
	return eventType == "mouse_move" || eventType == "mousemove"
}

// isPointerPress reports whether an event acts on what is under the pointer.
func isPointerPress(eventType string) bool {
	switch eventType {
	case "mouse_down", "mousedown", "mouse_click", "click", "dblclick", "mouse_scroll", "wheel":
		return true
	}
	return false
}

func isReleaseEvent(eventType string) bool {
	switch eventType {
	case "key_up", "keyup", "mouse_up", "mouseup":
		return true
	}
	return false
}

// noteStreamFailure logs a stream command that did nothing.
func (c *Client) noteStreamFailure(cmd Command, reason string) {
	report, unreported := c.streams.failures.note(cmd.Type, time.Now())
	if !report {
		return
	}
	log.Warn("command failed", "commandId", cmd.ID, "commandType", cmd.Type,
		"error", withoutKeyName(reason), "moreSinceLastReport", unreported)
}

// withoutKeyName replaces an error about a key. The platform input handlers name
// the key, its virtual-key code or its keysym there, and what a technician types
// is not for the log.
func withoutKeyName(reason string) string {
	if strings.Contains(strings.ToLower(reason), "key") {
		return "a key event could not be delivered"
	}
	return reason
}

// streamFailureLog lets one failure per command type through every
// streamFailureLogEvery, and counts the rest.
type streamFailureLog struct {
	mu   sync.Mutex
	last map[string]time.Time
	held map[string]int
}

func (l *streamFailureLog) note(cmdType string, now time.Time) (report bool, unreported int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if last, ok := l.last[cmdType]; ok && now.Sub(last) < streamFailureLogEvery {
		l.held[cmdType]++
		return false, 0
	}
	if l.last == nil {
		l.last, l.held = make(map[string]time.Time), make(map[string]int)
	}
	unreported = l.held[cmdType]
	l.last[cmdType], l.held[cmdType] = now, 0
	return true, unreported
}
