package providers

import (
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

type manifestTransport struct{}

func (manifestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return &http.Response{Request: req, StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("root\n")), ContentLength: 5}, nil
}

func TestManifestHTTPGolden(t *testing.T) {
	p := &S3Provider{Bucket: "bucket", Region: "us-east-1", client: s3.New(s3.Options{Region: "us-east-1", Credentials: aws.AnonymousCredentials{}, HTTPClient: &http.Client{Transport: manifestTransport{}}})}
	dst := filepath.Join(t.TempDir(), "output")
	const key = "snapshots/s1/manifest.json"
	if err := p.Download(key, dst); err != nil {
		t.Fatal(err)
	}
	if b, e := os.ReadFile(dst); e != nil || string(b) != "root\n" {
		t.Fatalf("%q %v", b, e)
	}

	if err := p.DownloadLimited(t.Context(), key, dst, 4); !errors.Is(err, ErrDownloadLimit) {
		t.Fatal(err)
	}
	if _, err := os.Stat(dst); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("partial file")
	}
}
