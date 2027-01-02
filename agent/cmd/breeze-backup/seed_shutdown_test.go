package main

import (
	"testing"
	"testing/synctest"
	"time"
)

func TestSeedShutdown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := newActiveCommandCanceller()
		_, other := c.track("ordinary")
		defer other()
		ctx, done := c.track("seed")
		unregister := c.registerSeedStop(seedRunRequest("seed"), func() { t.Error("shutdown requested publication") })
		cleaned := make(chan struct{})
		go func() {
			<-ctx.Done()
			time.Sleep(time.Second)
			close(cleaned)
			unregister()
			done()
		}()
		start := time.Now()
		c.cancelAll()
		select {
		case <-cleaned:
		default:
			t.Fatal("helper exited before marker cleanup")
		}
		if elapsed := time.Since(start); elapsed != time.Second {
			t.Fatalf("waited for ordinary command: %s", elapsed)
		}
	})
}
