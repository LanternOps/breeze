package storagesession

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"testing"
)

func TestDigestHeadPartialEvidence(t *testing.T) {
	p, b := digestStore(t, "valid")
	keys := []string{}
	for _, k := range []string{"good", "missing", "forbidden", "malformed", "omitted", "negative", "duplicate"} {
		keys = append(keys, objKey(k))
	}
	raw := sha256.Sum256([]byte("abc"))
	sum := base64.StdEncoding.EncodeToString(raw[:])
	object := func(i int, size any) any {
		return map[string]any{"key": keys[i], "size": size, "sha256": sum}
	}
	b.controlHook = func(op string, _ map[string]any, w http.ResponseWriter) bool {
		if op != "objects:head" {
			return false
		}
		writeJSON(w, 200, map[string]any{
			"objects": []any{object(3, "3"), object(0, 3), object(5, -1), object(6, 3), object(6, 3)},
			"denied":  []any{map[string]string{"key": keys[1], "code": "not_found"}, map[string]string{"key": keys[2], "code": "forbidden"}},
		})
		return true
	}
	got, err := p.CheckDigests(t.Context(), keys, func(string) (int64, string, string) { return 3, "A", sum })
	if err != nil || len(got) != len(keys) {
		t.Fatalf("got %v, %v", got, err)
	}
	for i, k := range keys {
		if got[k] != (i == 0) {
			t.Errorf("unexpected match for %s: %v", k, got[k])
		}
	}
}

func TestDigestHeadBatchFailure(t *testing.T) {
	noSleep(t)
	for _, status := range []int{502, 503, 403, 410} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			p, b := digestStore(t, "valid")
			p.desc.MaxBatch = 2
			keys := []string{objKey("a"), objKey("b"), objKey("c")}
			b.objects[keys[2]] = []byte("abc")
			original := b.controlHook
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if op == "objects:head" && body["keys"].([]any)[0] == keys[0] {
					w.WriteHeader(status)
					return true
				}
				return original(op, body, w)
			}
			got, err := p.CheckDigests(t.Context(), keys, func(string) (int64, string, string) { return 3, "B", "kAFQmDzST7DWlj99KOF/cg==" })
			if status == 410 {
				if !errors.Is(err, ErrSessionUnavailable) {
					t.Fatalf("got %v", err)
				}
				return
			}
			if err != nil || len(got) != 3 || got[keys[0]] || got[keys[1]] || !got[keys[2]] {
				t.Fatalf("got %v, %v", got, err)
			}
			if n := len(b.callsFor("objects:head")); status == 502 && n > 3 {
				t.Fatalf("charged %d HEAD calls", n)
			}
		})
	}
}

// Drop the response after the store has consumed and committed the body.
type lostAckTransport struct{ http.RoundTripper }

func (l lostAckTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := l.RoundTripper.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	_ = resp.Body.Close()
	return nil, io.ErrUnexpectedEOF
}

func TestDigestLostPutAcknowledgement(t *testing.T) {
	noSleep(t)
	p, b := digestStore(t, "valid")
	if err := p.EnableDigests("A", ""); err != nil {
		t.Fatal(err)
	}
	p.storage.Transport = lostAckTransport{p.storage.Transport}
	if err := p.Upload(writeTempData(t, []byte("abc")), objKey("files/data")); err != nil || len(b.storageRequests()) != 1 || len(b.callsFor("objects:head")) != 1 {
		t.Fatalf("lost response: %v", err)
	}
}

func TestDigestRetryAfterHeadFailure(t *testing.T) {
	noSleep(t)
	for _, multi := range []bool{true, false} {
		t.Run(fmt.Sprintf("multipart=%v", multi), func(t *testing.T) {
			p, b := digestStore(t, "valid")
			if err := p.EnableDigests("A", "A"); err != nil {
				t.Fatal(err)
			}
			key := objKey("files/data")
			if multi {
				p.singlePutMax = 1
				b.objects[key] = []byte("old")
			} else {
				storage := b.storageHook
				first := true
				b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
					if first {
						first = false
						w.WriteHeader(502)
						return true
					}
					return storage(w, r)
				}
			}
			original := b.controlHook
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if op == "objects:head" {
					w.WriteHeader(502)
					return true
				}
				return original(op, body, w)
			}
			err := p.Upload(writeTempData(t, []byte("abc")), key)
			if multi {
				if err == nil || string(b.objects[key]) != "old" || len(b.callsFor("objects:delete")) != 0 || len(b.callsFor("objects:head")) != 2 {
					t.Fatalf("incomplete HEAD after 412: %v", err)
				}
			} else if err != nil || string(b.objects[key]) != "abc" || len(b.callsFor("objects:head")) == 0 {
				t.Fatalf("retry: %v", err)
			}
		})
	}
}
