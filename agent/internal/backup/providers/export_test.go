package providers

import "testing"

// Test-only exports for the external providers_test package, which drives
// these providers through package backup (an internal test cannot import it:
// backup imports providers).

// FakeS3ForTest is the in-memory S3-compatible endpoint of digest_test.go.
type FakeS3ForTest struct{ f *fakeS3 }

// NewFakeS3ForTest starts the fake endpoint; it is closed when t ends.
func NewFakeS3ForTest(t *testing.T) (*FakeS3ForTest, string) {
	t.Helper()
	f, srv := newFakeS3(t)
	return &FakeS3ForTest{f: f}, srv.URL
}

// Only returns the single object the endpoint holds, failing t otherwise.
func (s *FakeS3ForTest) Only(t *testing.T) []byte {
	t.Helper()
	return s.f.only(t)
}

// SetS3MultipartThresholdForTest is setS3MultipartThresholdForTest.
func SetS3MultipartThresholdForTest(n int64) (restore func()) {
	return setS3MultipartThresholdForTest(n)
}

// SetLargeDigestUploadHookForTest is setLargeDigestUploadHookForTest.
func SetLargeDigestUploadHookForTest(fn func(mode string)) (restore func()) {
	return setLargeDigestUploadHookForTest(fn)
}
