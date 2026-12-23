package logging

import (
	"fmt"
	"testing"
	"time"
)

func TestRepeatLimitWritesOncePerKeyAndCounts(t *testing.T) {
	var l RepeatLimit
	now := time.Unix(1000, 0)
	if write, held := l.allowAt("a", now); !write || held != 0 {
		t.Fatalf("first line: %v, %d", write, held)
	}
	for i := 0; i < 5; i++ {
		if write, _ := l.allowAt("a", now.Add(9*time.Second)); write {
			t.Fatal("a repeated line was written within the interval")
		}
	}
	if write, _ := l.allowAt("b", now); !write {
		t.Fatal("another key was held back")
	}
	if write, held := l.allowAt("a", now.Add(repeatEvery)); !write || held != 5 {
		t.Fatalf("after the interval: %v, %d held, want true and 5", write, held)
	}
	if write, held := l.allowAt("a", now.Add(2*repeatEvery)); !write || held != 0 {
		t.Fatalf("the count did not start anew: %v, %d", write, held)
	}
}

func TestRepeatLimitForgetsTheOldestKey(t *testing.T) {
	var l RepeatLimit
	now := time.Unix(1000, 0)
	for i := 0; i <= maxRepeatKeys; i++ {
		l.allowAt(fmt.Sprint(i), now.Add(time.Duration(i)*time.Millisecond))
	}
	if len(l.keys) != maxRepeatKeys {
		t.Fatalf("%d keys, want %d", len(l.keys), maxRepeatKeys)
	}
	if _, ok := l.keys["0"]; ok {
		t.Fatal("the oldest key was kept")
	}
}
