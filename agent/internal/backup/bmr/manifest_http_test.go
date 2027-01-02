package bmr

import (
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type manifestTransport struct{}

func (manifestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return &http.Response{Request: req, StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("root\n")), ContentLength: 5}, nil
}

func TestManifestHTTPGolden(t *testing.T) {
	old := noAuthRedirectClient
	defer func() { noAuthRedirectClient = old }()
	noAuthRedirectClient = &http.Client{Transport: manifestTransport{}}
	p := newRecoveryDownloadProvider(t.Context(), "https://example.invalid", "token", &AuthenticatedDownloadDescriptor{URL: "https://example.invalid/download", PathPrefix: "snapshots/s1"})
	dst := filepath.Join(t.TempDir(), "output")
	const key = "snapshots/s1/manifest.json"
	if err := p.Download(key, dst); err != nil {
		t.Fatal(err)
	}
	if b, e := os.ReadFile(dst); e != nil || string(b) != "root\n" {
		t.Fatalf("%q %v", b, e)
	}

	if err := p.DownloadLimited(t.Context(), key, dst, 4); !errors.Is(err, providers.ErrDownloadLimit) {
		t.Fatal(err)
	}
	if _, err := os.Stat(dst); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("partial file")
	}
}
