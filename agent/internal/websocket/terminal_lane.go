package websocket

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"sync"
	"time"
)

// The server lets a connection send 300 messages at once and then 60 per second,
// drops the rest, and closes the connection when the drops go on. Desktop pictures
// may take 30 of those 60, so all terminals of a connection share 25. A key's echo
// goes out at once: only output that goes on for longer uses up the burst.
const (
	terminalBurst    = 50
	terminalInterval = time.Second / 25
	// maxTerminalPending is how much output of one terminal waits here, and so the
	// largest message. When it is full the terminal is read no further, and the
	// program in it waits, as it does for a slow screen.
	maxTerminalPending = 64 << 10
	// terminalOfflineWait is how long after the loss of the connection a full
	// terminal still waits. Then its older output is dropped: the program may be
	// the one that brings the network back. The server waits as long before it
	// gives a session up.
	terminalOfflineWait = 10 * time.Second
)

// terminalLane joins the output that a terminal produces between two messages.
type terminalLane struct {
	mu       sync.Mutex
	sessions map[string]*terminalPending
	room     chan struct{} // closed when a waiting writer is to look again
	wake     chan struct{} // tells the write pump that there is output
	paidTo   time.Time     // up to when the messages sent so far use up the rate
	// offlineAt is when the connection was lost, zero while there is one.
	offlineAt time.Time
}

type terminalPending struct {
	data  []byte
	taken time.Time
}

func newTerminalLane() *terminalLane {
	return &terminalLane{
		sessions: map[string]*terminalPending{},
		room:     make(chan struct{}),
		wake:     make(chan struct{}, 1),
	}
}

// setOffline notes when the connection was lost, or with a zero time that there
// is one again.
func (l *terminalLane) setOffline(at time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.offlineAt = at
	l.wakeWriters()
}

// wakeWriters lets waiting writers look again. The caller holds mu.
func (l *terminalLane) wakeWriters() {
	close(l.room)
	l.room = make(chan struct{})
}

// add keeps a copy of data, and waits while the terminal has no room, but no
// longer than terminalOfflineWait without a connection. It never splits data,
// which ends between two characters. It reports false once stop closes.
func (l *terminalLane) add(id string, data []byte, stop <-chan struct{}) bool {
	for {
		select {
		case <-stop:
			return false
		default:
		}

		l.mu.Lock()
		p := l.sessions[id]
		if p == nil {
			p = &terminalPending{}
			l.sessions[id] = p
		}
		full := len(p.data) > 0 && len(p.data)+len(data) > maxTerminalPending
		var giveUp <-chan time.Time
		if full && !l.offlineAt.IsZero() {
			if left := time.Until(l.offlineAt.Add(terminalOfflineWait)); left > 0 {
				giveUp = time.After(left)
			} else {
				log.Warn("dropping terminal output: no connection", "sessionId", id, "bytes", len(p.data))
				p.data, full = nil, false
			}
		}
		if !full {
			p.data = append(p.data, data...)
			l.mu.Unlock()
			select {
			case l.wake <- struct{}{}:
			default:
			}
			return true
		}
		room := l.room
		l.mu.Unlock()

		select {
		case <-room:
		case <-giveUp:
		case <-stop:
			return false
		}
	}
}

// take returns all waiting output of the terminal whose last message is the
// longest ago, so that a quiet terminal does not queue behind busy ones. Without
// data, a wait above zero says when to ask again.
func (l *terminalLane) take(now time.Time) (id string, data []byte, wait time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()

	var next *terminalPending
	for sid, p := range l.sessions {
		switch {
		case len(p.data) > 0:
			if next == nil || p.taken.Before(next.taken) {
				id, next = sid, p
			}
		case now.Sub(p.taken) > time.Second:
			delete(l.sessions, sid)
		}
	}
	if next == nil {
		return "", nil, 0
	}
	if l.paidTo.Before(now) {
		l.paidTo = now
	}
	if wait = l.paidTo.Sub(now) - (terminalBurst-1)*terminalInterval; wait > 0 {
		return "", nil, wait
	}
	l.paidTo = l.paidTo.Add(terminalInterval)

	data, next.data, next.taken = next.data, nil, now
	l.wakeWriters()
	return id, data, 0
}

// SendTerminalOutput queues output of a terminal. It waits while too much of it
// is still on its way. Without a connection it waits terminalOfflineWait at most.
func (c *Client) SendTerminalOutput(sessionId string, data []byte) error {
	if !c.terminals.add(sessionId, data, c.done) {
		return errors.New("client is stopped")
	}
	return nil
}

// terminalMessage is output on the wire. When the server advertises
// terminal_output_base64 in its connected handshake, output is base64-encoded so
// non-UTF-8 console bytes are not corrupted by JSON.
func (c *Client) terminalMessage(id string, data []byte) []byte {
	msg := map[string]string{"type": "terminal_output", "sessionId": id, "data": string(data)}
	if c.terminalOutputBase64Enabled() {
		msg["data"] = base64.StdEncoding.EncodeToString(data)
		msg["encoding"] = "base64"
	}
	b, _ := json.Marshal(msg) // a map of strings always marshals
	return b
}
