package wayland

import (
	"bufio"
	"io"
	"log/slog"
	"sync"
	"time"
)

// onceReadCloser closes the underlying reader at most once. The pipeline
// log drain and the share's Close both release the stderr read end.
type onceReadCloser struct {
	r    io.Reader
	c    io.Closer
	once sync.Once
}

func (o *onceReadCloser) Read(p []byte) (int, error) {
	if o == nil || o.r == nil {
		return 0, io.EOF
	}
	return o.r.Read(p)
}

func (o *onceReadCloser) Close() error {
	if o == nil || o.c == nil {
		return nil
	}
	var err error
	o.once.Do(func() { err = o.c.Close() })
	return err
}

// drainPipelineLog reads the pipeline's stderr to completion so a chatty
// gstreamer cannot block on a full pipe. Lines are truncated and limited.
// The reader is closed when the drain finishes.
func drainPipelineLog(r io.ReadCloser) {
	if r == nil {
		return
	}
	defer func() { _ = r.Close() }()
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 1024), 16<<10)
	var gate logGate
	for sc.Scan() {
		if emit, skipped := gate.allow(); emit {
			line := sc.Text()
			if len(line) > 300 {
				line = line[:300] + "..."
			}
			slog.Warn("wayland capture pipeline", "line", line, "suppressed", skipped)
		}
	}
	_, _ = io.Copy(io.Discard, r)
}

type logGate struct {
	mu         sync.Mutex
	next       time.Time
	suppressed int
}

func (g *logGate) allow() (emit bool, skipped int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	if now.Before(g.next) {
		g.suppressed++
		return false, 0
	}
	skipped = g.suppressed
	g.suppressed = 0
	g.next = now.Add(2 * time.Second)
	return true, skipped
}
