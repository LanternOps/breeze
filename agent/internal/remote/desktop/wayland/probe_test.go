package wayland

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestProbeCapture(t *testing.T) {
	ok := probeDeps{
		gst:    func() bool { return true },
		plugin: func() bool { return true },
		portal: func(context.Context) (bool, error) { return true, nil },
	}
	if err := probeCapture(context.Background(), ok); err != nil {
		t.Fatal(err)
	}
	noPortal := ok
	noPortal.portal = func(context.Context) (bool, error) { return false, nil }
	if err := probeCapture(context.Background(), noPortal); err == nil {
		t.Fatal("missing portal was accepted")
	}
	noPlugin := ok
	noPlugin.plugin = func() bool { return false }
	if err := probeCapture(context.Background(), noPlugin); err == nil {
		t.Fatal("missing plugin was accepted")
	}
	portalErr := ok
	portalErr.portal = func(context.Context) (bool, error) { return false, errors.New("bus down") }
	if err := probeCapture(context.Background(), portalErr); err == nil || !strings.Contains(err.Error(), "bus down") {
		t.Fatalf("portal error = %v", err)
	}
}

func TestGstEmitsRawBGRx(t *testing.T) {
	args := strings.Join(gstRawArgs(42), " ")
	if !strings.Contains(args, "video/x-raw,format=BGRx,framerate=10/1") {
		t.Fatalf("pipeline = %s, want raw BGRx", args)
	}
	if strings.Contains(args, "jpeg") || strings.Contains(args, "fd=1") == false {
		t.Fatalf("pipeline = %s", args)
	}
	if !strings.Contains(args, "path=42") || !strings.Contains(args, "fd=3") {
		t.Fatalf("pipeline = %s, want the portal fd and node", args)
	}
}

// TestWaylandBackend_ProbeRunsWithoutRoot pins that the helper's probe is a
// file check plus a session-bus introspect. It does not call the root-side
// session tools, and the decision itself performs no process start.
func TestWaylandBackend_ProbeRunsWithoutRoot(t *testing.T) {
	if err := probeCapture(context.Background(), probeDeps{
		gst:    func() bool { return true },
		plugin: func() bool { return true },
		portal: func(context.Context) (bool, error) { return true, nil },
	}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"probe_linux.go", "backend_linux.go", "portal_linux.go"} {
		src, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		text := string(src)
		for _, bad := range []string{"loginctl", "systemd-run", "busctl", "Geteuid", "Getuid"} {
			if strings.Contains(text, bad) {
				t.Errorf("%s contains %q; the helper probe must run in the user session", name, bad)
			}
		}
	}
}

func TestPipewirePluginFile(t *testing.T) {
	dir := t.TempDir()
	if pipewirePluginIn([]string{dir}) {
		t.Fatal("empty directory reported a plugin")
	}
	nested := dir + "/x86_64-linux-gnu/gstreamer-1.0"
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(nested+"/libgstpipewire.so", []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !pipewirePluginIn([]string{dir}) {
		t.Fatal("plugin file was not found")
	}
}
