package logging

import (
	"sync"
	"time"
)

const (
	repeatEvery = 10 * time.Second
	// maxRepeatKeys bounds the keys remembered.
	maxRepeatKeys = 256
)

// RepeatLimit lets a line that would be written over and over through once per
// key every 10 seconds, and counts the ones in between. The zero value is ready
// to use.
type RepeatLimit struct {
	mu   sync.Mutex
	keys map[string]*repeated
}

type repeated struct {
	last time.Time
	held int
}

// Allow reports whether to write the line now, and how many with the same key
// were not written since the last one that was.
func (l *RepeatLimit) Allow(key string) (write bool, held int) {
	return l.allowAt(key, time.Now())
}

func (l *RepeatLimit) allowAt(key string, now time.Time) (write bool, held int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	r := l.keys[key]
	if r == nil {
		if l.keys == nil {
			l.keys = make(map[string]*repeated)
		}
		if len(l.keys) >= maxRepeatKeys {
			l.forgetOldest()
		}
		l.keys[key] = &repeated{last: now}
		return true, 0
	}
	if now.Sub(r.last) < repeatEvery {
		r.held++
		return false, 0
	}
	held = r.held
	r.last, r.held = now, 0
	return true, held
}

func (l *RepeatLimit) forgetOldest() {
	var oldest string
	var when time.Time
	for key, r := range l.keys {
		if when.IsZero() || r.last.Before(when) {
			oldest, when = key, r.last
		}
	}
	delete(l.keys, oldest)
}
