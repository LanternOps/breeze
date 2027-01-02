package ech

import (
	"net/http"
	"runtime/debug"
	"strings"
	"testing"
)

func TestGo127Defaults(t *testing.T) {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		t.Fatal("no build info")
	}
	var godebug string
	for _, s := range info.Settings {
		if s.Key == "DefaultGODEBUG" {
			godebug = s.Value
		}
	}
	if !strings.Contains(godebug, "x509sslcertoverrideplatform=0") {
		t.Errorf("DefaultGODEBUG = %q, want x509sslcertoverrideplatform=0", godebug)
	}
	for name, tr := range map[string]*http.Transport{
		"NewTransport":     NewTransport(nil),
		"DefaultTransport": http.DefaultTransport.(*http.Transport),
	} {
		if tr.HTTP2 == nil || tr.HTTP2.MaxReadFrameSize != 16<<10 {
			t.Errorf("%s HTTP2 = %+v, want MaxReadFrameSize 16 KiB", name, tr.HTTP2)
		}
	}
}
