package discovery

import (
	"context"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// WebCheck is what the web check says about one open port. The zero value is a port
// that was not checked, and is left out of the JSON.
type WebCheck struct {
	Checked bool
	Server  *WebServer // nil: no web server answered; null in the JSON
}

// WebServer is a web server that answered.
type WebServer struct {
	Scheme    string `json:"scheme"`        // http or https
	TLS       string `json:"tls,omitempty"` // trusted or untrusted; only with https
	CheckedAt string `json:"checkedAt"`     // RFC 3339
}

func checkWebPorts(ctx context.Context, b *netguard.Binding, found map[string][]OpenPort, workers int) {
}
