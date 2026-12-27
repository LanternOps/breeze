package storagesession

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
)

// Concurrent small reads and uploads all go to one host. They must not set up a
// new connection for most objects.
func TestStorageClientKeepsConnections(t *testing.T) {
	const workers, rounds = 16, 20
	var opened atomic.Int32
	var arrived sync.WaitGroup
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		// Every worker of the round is connected at the same time.
		arrived.Done()
		arrived.Wait()
		_, _ = io.WriteString(w, "data")
	}))
	srv.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			opened.Add(1)
		}
	}
	srv.Start()
	defer srv.Close()
	client := storageClient(nil)
	defer client.CloseIdleConnections()
	for range rounds {
		var done sync.WaitGroup
		arrived.Add(workers)
		for range workers {
			done.Go(func() {
				resp, err := client.Get(srv.URL)
				if err != nil {
					t.Error(err)
					arrived.Done()
					return
				}
				drain(resp)
			})
		}
		done.Wait()
	}
	if n := opened.Load(); n > 2*workers {
		t.Errorf("%d connections for %d requests by %d workers", n, workers*rounds, workers)
	}
}
