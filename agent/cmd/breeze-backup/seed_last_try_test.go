package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
)

// lastTry runs the parts of a backup through the command loop of the helper,
// over a connection to an agent and a storage session. Nothing below the two
// ends is replaced.
type lastTry struct {
	*writeEnv
	root, home string
	part       int
	reached    chan struct{} // the upload of the big file has begun
	refuse     chan struct{} // closed to answer that upload with a refusal
	lost       bool          // the storage session is revoked
	process    bool          // the helper is a process of its own
}

const lastTryBig = "big-file"

func newLastTry(t *testing.T) *lastTry {
	t.Helper()
	version, agent := runSeedProtocolVersion, helperAgentID
	runSeedProtocolVersion, helperAgentID = 1, wiringAgentID
	t.Cleanup(func() { runSeedProtocolVersion, helperAgentID = version, agent })
	s := &lastTry{writeEnv: newWriteEnv(t), root: t.TempDir(), home: filepath.Join(t.TempDir(), "home")}
	storageSessionOptions.ControlCallsPerMinute = -1
	if _, err := backup.TrustedStateDir(s.home); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", s.home)
	t.Setenv("USERPROFILE", s.home)
	s.controlHook = s.control
	s.storageHook = s.store
	return s
}

func (s *lastTry) snapshotID() string {
	return fmt.Sprintf("snapshot-20261128T101500Z-%024x", s.part)
}

// control adds signed checksums to the session, which a backup in parts needs.
func (s *lastTry) control(op string, body map[string]any, reply func(int, any)) bool {
	if s.lost {
		reply(http.StatusUnauthorized, map[string]string{"code": "session_revoked"})
		return true
	}
	switch op {
	case "objects:resolve":
		var objects []map[string]any
		for _, raw := range body["requests"].([]any) {
			req := raw.(map[string]any)
			headers := map[string]string{}
			if sum, ok := req["sha256"].(string); ok {
				headers["x-amz-checksum-sha256"] = sum
			}
			if sum, ok := req["md5"].(string); ok {
				headers["content-md5"] = sum
			}
			target := s.storage.URL + "/o?k=" + url.QueryEscape(req["key"].(string))
			switch req["method"] {
			case "UPLOAD_PART":
				target += "&u=refused"
			case "PUT":
				headers["if-none-match"] = "*"
			}
			if req["method"] != "GET" {
				headers["content-length"] = strconv.FormatInt(int64(req["size"].(float64)), 10)
			}
			objects = append(objects, map[string]any{"key": req["key"], "method": req["method"], "headers": headers,
				"uploadId": req["uploadId"], "partNumber": req["partNumber"], "url": target,
				"expiresAt": time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)})
		}
		reply(200, map[string]any{"objects": objects, "denied": []any{}})
	case "multipart:create":
		reply(200, map[string]string{"uploadId": "refused"})
	case "objects:head":
		var objects, denied []map[string]any
		for _, raw := range body["keys"].([]any) {
			data, ok := s.objects[raw.(string)]
			if !ok {
				denied = append(denied, map[string]any{"key": raw, "code": "not_found"})
				continue
			}
			sum := sha256.Sum256(data)
			objects = append(objects, map[string]any{"key": raw, "size": len(data), "sha256": base64.StdEncoding.EncodeToString(sum[:]), "etag": `"x"`})
		}
		reply(200, map[string]any{"objects": objects, "denied": denied})
	default:
		return false
	}
	return true
}

func (s *lastTry) store(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodPut {
		return false
	}
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return true
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	if r.URL.Query().Has("u") { // no signed checksums for uploads in pieces
		http.Error(w, "<Error><Code>InvalidRequest</Code></Error>", http.StatusBadRequest)
		return true
	}
	if strings.Contains(r.URL.Query().Get("k"), lastTryBig) {
		s.mu.Lock()
		reached, refuse := s.reached, s.refuse
		s.mu.Unlock()
		reached <- struct{}{}
		select {
		case <-r.Context().Done():
		case <-refuse:
			w.WriteHeader(http.StatusForbidden)
		}
		return true
	}
	sum := sha256.Sum256(data)
	if r.Header.Get("x-amz-checksum-sha256") != base64.StdEncoding.EncodeToString(sum[:]) {
		http.Error(w, "<Error><Code>BadDigest</Code></Error>", http.StatusBadRequest)
		return true
	}
	return false
}

// run sends the next part, or the same one again, and returns once the helper
// would exit. meanwhile gets the agent's end when the big file is uploading.
func (s *lastTry) run(t *testing.T, meanwhile func(agent *ipc.Conn, signal func())) (stdout string) {
	t.Helper()
	const series = "10101010-1234-4567-8abc-123456789abc"
	block := map[string]any{
		"protocolVersion": 1, "seriesId": series, "baseEpoch": s.part - 1, "ordinal": s.part, "sliceKind": "seed",
		"baseSnapshotId": nil, "baseManifestSha256": nil, "windowClosesAt": nil,
		"layoutFingerprint": strings.Repeat("a", 64), "filterFingerprint": strings.Repeat("b", 64),
		"sliceMaxSeconds": 3600, "stopPublishSeconds": 900, "reserveSeconds": 7200, "lowWaterFraction": 0.1,
	}
	payload := map[string]any{
		"jobId": fmt.Sprintf("0b7f3c2e-5a1d-4c8e-9f60-%012d", s.part), "configId": "c0ffee00-0000-4000-8000-000000000001",
		"provider": "s3", "paths": []string{s.root}, "baseSnapshotId": "", "vss": false,
		"publishLeaseExpiresAt": time.Now().Add(20 * time.Hour).UTC().Format(time.RFC3339), "seed": block,
	}
	if s.part > 1 {
		base := fmt.Sprintf("snapshot-20261128T101500Z-%024x", s.part-1)
		key := "snapshots/" + base + "/manifest.json"
		s.mu.Lock()
		manifest := s.objects[key]
		s.mu.Unlock()
		sum := sha256.Sum256(manifest)
		digest := hex.EncodeToString(sum[:])
		block["sliceKind"], block["baseSnapshotId"], block["baseManifestSha256"] = "reconcile", base, digest
		payload["baseSnapshotId"] = base
		payload["baseAttestation"] = map[string]any{"manifestKey": key, "manifestSha256": digest, "manifestSize": len(manifest)}
	}
	session := s.session()
	session["snapshotId"] = s.snapshotID()
	session["storageIdentity"] = "s3|store.example|bucket|"
	session["deadline"] = time.Now().Add(20 * time.Hour).UTC().Format(time.RFC3339)
	session["capabilities"] = append(session["capabilities"].([]string), "digest_put", "head")
	payload["storageSession"] = session

	s.mu.Lock()
	s.reached, s.refuse, s.lost = make(chan struct{}, 8), make(chan struct{}), false
	s.mu.Unlock()
	ctx, signal := context.WithCancel(t.Context())
	defer signal()
	exited := make(chan struct{})
	var agentSide net.Conn
	if s.process {
		agentSide = s.startProcess(t, exited)
	} else {
		var helperSide net.Conn
		agentSide, helperSide = net.Pipe()
		go func() {
			defer close(exited)
			commandLoop(ctx, ipc.NewConn(helperSide), nil, nil, time.Hour)
		}()
	}
	defer func() { _ = agentSide.Close() }()
	agent := ipc.NewConn(agentSide)
	results := backupResults(agent)
	if err := agent.SendTyped("part", backupipc.TypeBackupCommand, backupipc.BackupCommandRequest{
		CommandID: "part", CommandType: backupipc.CommandBackupRun, Payload: sessionPayloadJSON(t, payload)}); err != nil {
		t.Fatal(err)
	}
	began := false
	for exited != nil {
		select {
		case <-s.reached:
			if meanwhile == nil {
				t.Fatal("the big file was uploaded")
			}
			began = true
			meanwhile(agent, signal)
		case env, ok := <-results:
			if !ok {
				results = nil
				continue
			}
			var result backupipc.BackupCommandResult
			if err := json.Unmarshal(env.Payload, &result); err != nil {
				t.Fatal(err)
			}
			if stdout = result.Stdout; !result.Success && !began {
				t.Fatalf("part %d: %s", s.part, result.Stderr)
			}
			_ = agentSide.Close()
		case <-exited:
			exited = nil
		case <-time.After(time.Minute):
			t.Fatal("the helper does not end")
		}
	}
	if meanwhile != nil && !began {
		t.Fatal("the big file was not uploaded")
	}
	return stdout
}

func (s *lastTry) state(t *testing.T, name string) string {
	t.Helper()
	found, err := filepath.Glob(filepath.Join(s.home, ".breeze", "backup-journal", "seed", "*", "*", name))
	if err != nil || len(found) != 1 {
		t.Fatalf("%s: %v, %v", name, found, err)
	}
	return found[0]
}

type lastTryRecord struct {
	Reason                                   string
	Crashes, Failures, Stops, Windows, Turns int
	LongestWindow                            time.Duration
}

// record is what the state folder says about the big file.
func (s *lastTry) record(t *testing.T) (last lastTryRecord) {
	t.Helper()
	data, err := os.ReadFile(s.state(t, "outstanding"))
	if err != nil {
		t.Fatal(err)
	}
	for len(data) >= 4 {
		n := int(binary.BigEndian.Uint32(data))
		last = lastTryRecord{}
		if err := json.Unmarshal(data[4:4+n], &last); err != nil {
			t.Fatal(err)
		}
		data = data[4+n:]
	}
	return last
}

// putOff stores one part and then loses power twice while the big file is
// uploading. All a power cut leaves of an upload is its marker.
func (s *lastTry) putOff(t *testing.T) {
	t.Helper()
	write := func(name string) {
		if err := os.WriteFile(filepath.Join(s.root, name), []byte("content of "+name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("a.txt")
	write("b.txt")
	s.part = 1
	if out := s.run(t, nil); !strings.Contains(out, `"seedStopReason":"inventory_exhausted"`) {
		t.Fatalf("first part: %s", out)
	}
	s.part = 2
	write(lastTryBig)
	for range 2 {
		var marker []byte
		s.run(t, func(agent *ipc.Conn, _ func()) {
			var err error
			if marker, err = os.ReadFile(s.state(t, "flight")); err != nil {
				t.Error(err)
			}
			_ = agent.Close()
		})
		if err := os.WriteFile(filepath.Join(filepath.Dir(s.state(t, "outstanding")), "flight"), marker, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// The service stops while the last try uploads. The helper only sees that the
// connection to the agent ends, and it has to have counted the try when it exits.
func TestSeedLastTryStopped(t *testing.T) {
	for name, stop := range map[string]func(agent *ipc.Conn, signal func()){
		"the agent is gone":  func(agent *ipc.Conn, _ func()) { _ = agent.Close() },
		"a shutdown signal":  func(_ *ipc.Conn, signal func()) { signal() },
		"a shutdown command": func(agent *ipc.Conn, _ func()) { _ = agent.SendTyped("bye", backupipc.TypeBackupShutdown, nil) },
	} {
		t.Run(name, func(t *testing.T) {
			s := newLastTry(t)
			s.putOff(t)
			for tries := 1; tries <= 2; tries++ {
				s.run(t, stop)
				got := s.record(t)
				if got.Crashes != 2 || got.Stops != tries || got.Turns != tries || got.LongestWindow <= 0 || got.Reason != "" {
					t.Fatalf("after %d stops: %+v", tries, got)
				}
				if _, err := os.Stat(filepath.Join(filepath.Dir(s.state(t, "outstanding")), "flight")); !os.IsNotExist(err) {
					t.Fatalf("a clean stop left a marker: %v", err)
				}
			}
		})
	}
}

// A storage session that ends while the agent is still there is no stop.
func TestSeedLastTrySessionLost(t *testing.T) {
	s := newLastTry(t)
	s.putOff(t)
	s.run(t, func(*ipc.Conn, func()) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if !s.lost {
			s.lost = true
			close(s.refuse)
		}
	})
	if got := s.record(t); got.Crashes != 2 || got.Stops != 0 || got.Turns != 0 || got.Windows != 0 || got.Reason != "" {
		t.Fatalf("%+v", got)
	}
}

// startProcess runs the helper as a child of this test. exited closes once it
// has ended by itself.
func (s *lastTry) startProcess(t *testing.T, exited chan struct{}) net.Conn {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	if err := listener.(*net.TCPListener).SetDeadline(time.Now().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestLastTryProcess$")
	cmd.Env = append(os.Environ(), "LAST_TRY_ADDR="+listener.Addr().String(), "LAST_TRY_API="+s.api.URL, "LAST_TRY_HOME="+s.home)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		defer close(exited)
		if err := cmd.Wait(); err != nil {
			t.Errorf("the helper did not end by itself: %v", err)
		}
	}()
	return conn
}

// TestLastTryProcess is the helper process of the test below, not a test.
func TestLastTryProcess(t *testing.T) {
	address := os.Getenv("LAST_TRY_ADDR")
	if address == "" {
		t.Skip("only runs as a child process")
	}
	t.Setenv("HOME", os.Getenv("LAST_TRY_HOME")) // TestMain gave this process another
	t.Setenv("USERPROFILE", os.Getenv("LAST_TRY_HOME"))
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}} // the servers of the parent test
	runSeedProtocolVersion, helperAgentID = 1, wiringAgentID
	storageSessionOptions = storagesession.Options{ControlClient: client, StorageClient: client, ControlCallsPerMinute: -1}
	loadStorageSessionCredentials = func() (storagesession.Credentials, error) {
		return storagesession.Credentials{AgentID: wiringAgentID, AgentToken: "brz_wiring", ControlPlaneOrigins: []string{os.Getenv("LAST_TRY_API")}}, nil
	}
	conn, err := net.Dial("tcp", address)
	if err != nil {
		os.Exit(1)
	}
	commandLoop(context.Background(), ipc.NewConn(conn), nil, nil, time.Hour)
}

// The agent ends the connection and gives the helper 1.5 s before it kills it
// (sessionbroker.StopBackupHelper). The try is counted and no marker is left
// when the process is gone.
func TestSeedLastTryProcessEnds(t *testing.T) {
	s := newLastTry(t)
	s.putOff(t)
	s.process = true
	for tries := 1; tries <= 2; tries++ {
		var closed time.Time
		s.run(t, func(agent *ipc.Conn, _ func()) {
			closed = time.Now()
			_ = agent.Close()
		})
		t.Logf("the process ended after %v", time.Since(closed))
		if got := s.record(t); got.Crashes != 2 || got.Stops != tries || got.Turns != tries || got.Reason != "" {
			t.Fatalf("after %d stops: %+v", tries, got)
		}
		if _, err := os.Stat(filepath.Join(filepath.Dir(s.state(t, "outstanding")), "flight")); !os.IsNotExist(err) {
			t.Fatalf("a marker is left: %v", err)
		}
	}
}
