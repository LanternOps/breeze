package clipboard

import (
	"runtime"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

type panickingProvider struct{ stubProvider }

func (*panickingProvider) GetContent() (Content, error) { panic("clipboard read") }

func TestWatcherPanicReachesTheHelper(t *testing.T) {
	where := make(chan string, 1)
	rtcguard.SetPanicHandler(func(w string, _ any, _ []byte) {
		where <- w
		runtime.Goexit() // a helper's own handler ends the process
	})
	t.Cleanup(func() { rtcguard.SetPanicHandler(nil) })

	c := newClipboardSyncWithSender(nil, &panickingProvider{}, Policy{HostToViewer: true})
	c.Watch()
	t.Cleanup(c.Stop)
	select {
	case got := <-where:
		if got != "clipboard watcher" {
			t.Errorf("panic reported in %q", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no panic was reported")
	}
}
