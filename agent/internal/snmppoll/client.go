package snmppoll

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gosnmp/gosnmp"
)

// SNMPVersion separates an unset version from SNMPv1 (zero in gosnmp).
type SNMPVersion string

const (
	Version1  SNMPVersion = "1"
	Version2c SNMPVersion = "2c"
	Version3  SNMPVersion = "3"
)

func (v SNMPVersion) goSNMPVersion() (gosnmp.SnmpVersion, error) {
	switch v {
	case Version1:
		return gosnmp.Version1, nil
	case Version2c:
		return gosnmp.Version2c, nil
	case Version3:
		return gosnmp.Version3, nil
	default:
		return 0, fmt.Errorf("unsupported SNMP version %q", v)
	}
}

// SNMPAuth holds SNMP v2c community or v3 authentication parameters.
type SNMPAuth struct {
	Community      string
	Username       string
	AuthProtocol   gosnmp.SnmpV3AuthProtocol
	AuthPassphrase string
	PrivProtocol   gosnmp.SnmpV3PrivProtocol
	PrivPassphrase string
	SecurityLevel  gosnmp.SnmpV3MsgFlags
}

// SNMPClientConfig defines connection settings for an SNMP client.
type SNMPClientConfig struct {
	Target         string
	Port           uint16
	Version        SNMPVersion
	Auth           SNMPAuth
	Timeout        time.Duration
	Retries        int
	MaxRepetitions uint32

	// The fields below bind the client to one network (#12374). Unset,
	// the system chooses the interface and the source address.

	// LocalAddr is the source, "a.b.c.d:port"; port 0 takes any.
	LocalAddr string
	// Control runs on the socket before it is used (net.Dialer.Control).
	Control func(network, address string, c syscall.RawConn) error
	// Context ends the client: once it is done nothing more is sent, and a
	// request that waits for its answer returns.
	Context context.Context
	// BeforeSend runs before every packet, the repeats included. It may wait:
	// the time for the answer starts after it. Its error keeps the packet back.
	BeforeSend func() error
	// MaySend is the last look, directly before the write; it does not wait.
	// After false, BeforeSend runs again. Unset, BeforeSend decides alone.
	MaySend func() bool
	// NoPacketLog keeps the exchange out of the debug log.
	NoPacketLog bool
}

// SNMPClient wraps gosnmp with helper methods.
type SNMPClient struct {
	client *gosnmp.GoSNMP
	// release detaches the client from its config's Context; nil without one.
	release func() bool
}

// NewClient creates and connects an SNMP client for v1, v2c or v3.
func NewClient(config SNMPClientConfig) (*SNMPClient, error) {
	config = normalizeClientConfig(config)
	if config.Target == "" {
		return nil, errors.New("SNMP target is required")
	}

	version, err := config.Version.goSNMPVersion()
	if err != nil {
		return nil, err
	}

	gs := &gosnmp.GoSNMP{
		Target:         config.Target,
		Port:           config.Port,
		Version:        version,
		Timeout:        config.Timeout,
		Retries:        config.Retries,
		MaxRepetitions: config.MaxRepetitions,
		// Never UseUnconnectedUDPSocket: gosnmp skips Control on that path.
		LocalAddr: config.LocalAddr,
		Control:   config.Control,
		Context:   config.Context,
	}

	if !config.NoPacketLog {
		gs.Logger = gosnmp.NewLogger(snmpDebugLogger{})
	}

	switch config.Version {
	case Version3:
		if config.Auth.Username == "" {
			return nil, errors.New("SNMP v3 username is required")
		}
		gs.SecurityModel = gosnmp.UserSecurityModel
		gs.MsgFlags = config.Auth.SecurityLevel
		gs.SecurityParameters = &gosnmp.UsmSecurityParameters{
			UserName:                 config.Auth.Username,
			AuthenticationProtocol:   config.Auth.AuthProtocol,
			AuthenticationPassphrase: config.Auth.AuthPassphrase,
			PrivacyProtocol:          config.Auth.PrivProtocol,
			PrivacyPassphrase:        config.Auth.PrivPassphrase,
		}
	default:
		gs.Community = config.Auth.Community
	}

	if err := gs.Connect(); err != nil {
		return nil, fmt.Errorf("SNMP connect failed: %w", err)
	}

	if config.BeforeSend != nil {
		gs.Conn = &gatedConn{Conn: gs.Conn, before: config.BeforeSend, may: config.MaySend}
	}
	c := &SNMPClient{client: gs}
	if config.Context != nil {
		conn := gs.Conn // gosnmp looks at the context only between requests
		c.release = context.AfterFunc(config.Context, func() { _ = conn.Close() })
	}
	return c, nil
}

// gatedConn asks before every packet. gosnmp sets the deadline of a request
// before it sends, so the time spent on asking is added to it.
type gatedConn struct {
	net.Conn
	before   func() error
	may      func() bool // nil: always
	deadline time.Time
}

func (c *gatedConn) SetDeadline(t time.Time) error {
	c.deadline = t
	return c.Conn.SetDeadline(t)
}

func (c *gatedConn) Write(p []byte) (int, error) {
	asked := time.Now()
	for {
		if err := c.before(); err != nil {
			return 0, err
		}
		if !c.deadline.IsZero() {
			if err := c.Conn.SetDeadline(c.deadline.Add(time.Since(asked))); err != nil {
				return 0, err
			}
		}
		if c.may == nil || c.may() {
			return c.Conn.Write(p)
		}
	}
}

// Close releases the underlying connection.
func (c *SNMPClient) Close() {
	if c == nil || c.client == nil || c.client.Conn == nil {
		return
	}
	if c.release != nil {
		c.release()
	}
	_ = c.client.Conn.Close()
}

// Get fetches a single OID.
func (c *SNMPClient) Get(oid string) (gosnmp.SnmpPDU, error) {
	if oid == "" {
		return gosnmp.SnmpPDU{}, errors.New("oid is required")
	}
	packet, err := c.client.Get([]string{oid})
	if err != nil {
		return gosnmp.SnmpPDU{}, err
	}
	if packet == nil || len(packet.Variables) == 0 {
		return gosnmp.SnmpPDU{}, errors.New("SNMP response contained no variables")
	}
	return packet.Variables[0], nil
}

// GetMulti fetches multiple OIDs in a single GET request.
func (c *SNMPClient) GetMulti(oids []string) ([]gosnmp.SnmpPDU, error) {
	if len(oids) == 0 {
		return nil, nil
	}
	return getMulti(oids, c.client.Get)
}

func getMulti(oids []string, get func([]string) (*gosnmp.SnmpPacket, error)) ([]gosnmp.SnmpPDU, error) {
	packet, err := get(oids)
	if err != nil {
		return nil, err
	}
	if packet == nil {
		return nil, errors.New("SNMP response was empty")
	}
	if packet.Error != gosnmp.NoError {
		return nil, &SnmpStatusError{Status: packet.Error, Index: packet.ErrorIndex}
	}
	return packet.Variables, nil
}

// Walk returns every PDU in the subtree rooted at rootOID.
// It uses GETNEXT for v1 and GETBULK for v2c/v3.
func (c *SNMPClient) Walk(rootOID string) ([]gosnmp.SnmpPDU, error) {
	if rootOID == "" {
		return nil, errors.New("root OID is required")
	}
	if c == nil || c.client == nil {
		return nil, errors.New("SNMP client is not connected")
	}
	walk := c.client.BulkWalkAll
	if c.client.Version == gosnmp.Version1 {
		walk = c.client.WalkAll
	}
	pdus, err := walk(rootOID)
	if err != nil {
		return nil, fmt.Errorf("SNMP walk of %s failed: %w", rootOID, err)
	}
	return pdus, nil
}

// BulkWalk returns all subtree PDUs using GETBULK, or GETNEXT for v1.
func (c *SNMPClient) BulkWalk(rootOID string) ([]gosnmp.SnmpPDU, error) {
	if rootOID == "" {
		return nil, errors.New("oid is required")
	}
	if c == nil || c.client == nil {
		return nil, errors.New("SNMP client is not connected")
	}
	walk := c.client.BulkWalkAll
	if c.client.Version == gosnmp.Version1 {
		walk = c.client.WalkAll
	}
	pdus, err := walk(rootOID)
	if err != nil {
		return nil, err
	}
	return pdus, nil
}

func normalizeClientConfig(config SNMPClientConfig) SNMPClientConfig {
	if config.Port == 0 {
		config.Port = 161
	}
	if config.Version == "" {
		config.Version = Version2c
	}
	if config.Timeout == 0 {
		config.Timeout = 2 * time.Second
	}
	if config.Retries == 0 {
		config.Retries = 1
	}
	if config.MaxRepetitions == 0 {
		config.MaxRepetitions = 10
	}

	if config.Version == Version3 {
		if config.Auth.SecurityLevel == 0 {
			config.Auth.SecurityLevel = inferSecurityLevel(config.Auth)
		}
		if config.Auth.AuthProtocol == 0 {
			config.Auth.AuthProtocol = gosnmp.NoAuth
		}
		if config.Auth.PrivProtocol == 0 {
			config.Auth.PrivProtocol = gosnmp.NoPriv
		}
	} else if config.Auth.Community == "" {
		config.Auth.Community = "public"
	}

	return config
}

func inferSecurityLevel(auth SNMPAuth) gosnmp.SnmpV3MsgFlags {
	if auth.PrivPassphrase != "" || auth.PrivProtocol != gosnmp.NoPriv {
		return gosnmp.AuthPriv
	}
	if auth.AuthPassphrase != "" || auth.AuthProtocol != gosnmp.NoAuth {
		return gosnmp.AuthNoPriv
	}
	return gosnmp.NoAuthNoPriv
}

// ParseAuthProtocol converts a string (e.g. "SHA", "MD5") to a gosnmp auth protocol.
func ParseAuthProtocol(s string) gosnmp.SnmpV3AuthProtocol {
	switch strings.ToUpper(s) {
	case "MD5":
		return gosnmp.MD5
	case "SHA", "SHA1":
		return gosnmp.SHA
	case "SHA224":
		return gosnmp.SHA224
	case "SHA256":
		return gosnmp.SHA256
	case "SHA384":
		return gosnmp.SHA384
	case "SHA512":
		return gosnmp.SHA512
	default:
		return gosnmp.NoAuth
	}
}

// ParsePrivProtocol converts a string (e.g. "AES", "DES") to a gosnmp priv protocol.
func ParsePrivProtocol(s string) gosnmp.SnmpV3PrivProtocol {
	switch strings.ToUpper(s) {
	case "DES":
		return gosnmp.DES
	case "AES", "AES128":
		return gosnmp.AES
	case "AES192":
		return gosnmp.AES192
	case "AES256":
		return gosnmp.AES256
	case "AES192C":
		return gosnmp.AES192C
	case "AES256C":
		return gosnmp.AES256C
	default:
		return gosnmp.NoPriv
	}
}

// WalkBounded streams a GETBULK walk (GETNEXT for v1), calling fn for each PDU, and
// stops the moment fn returns an error.
//
// Deliberately NOT BulkWalkAll (which Walk and BulkWalk above use): BulkWalkAll
// buffers the entire subtree before returning, so a caller that wants to cap
// rows, bytes or wall clock has already paid all three by the time it can look.
// A bound that only applies after the fact bounds nothing, and this walks
// customer hardware — an FDB table on a busy switch is unbounded in practice.
func (c *SNMPClient) WalkBounded(rootOID string, fn gosnmp.WalkFunc) error {
	if rootOID == "" {
		return errors.New("oid is required")
	}
	if c == nil || c.client == nil {
		return errors.New("SNMP client is not connected")
	}
	if fn == nil {
		return errors.New("walk callback is required")
	}
	if c.client.Version == gosnmp.Version1 {
		return walkNextPages(rootOID, fn, c.client.GetNext)
	}
	return walkBulkPages(rootOID, fn, c.client.GetBulk, c.client.MaxRepetitions)
}

func walkNextPages(rootOID string, fn gosnmp.WalkFunc, getNext func([]string) (*gosnmp.SnmpPacket, error)) error {
	return walkBulkPages(rootOID, fn, func(oids []string, _ uint8, _ uint32) (*gosnmp.SnmpPacket, error) {
		packet, err := getNext(oids)
		// SNMPv1 signals end-of-MIB with NoSuchName instead of EndOfMibView.
		if err == nil && packet != nil && packet.Error == gosnmp.NoSuchName {
			return &gosnmp.SnmpPacket{}, nil
		}
		return packet, err
	}, 1)
}

// SnmpStatusError preserves an agent's protocol-level refusal to complete a walk.
type SnmpStatusError struct {
	Status gosnmp.SNMPError
	Index  uint8
}

func (e *SnmpStatusError) Error() string {
	return fmt.Sprintf("SNMP status %s at index %d", e.Status, e.Index)
}

type snmpDebugLogger struct{}

func (snmpDebugLogger) Print(v ...any)                 { slog.Debug(fmt.Sprint(v...)) }
func (snmpDebugLogger) Printf(format string, v ...any) { slog.Debug(fmt.Sprintf(format, v...)) }

// walkBulkPages keeps the page transport injectable for tests without a socket.
// gosnmp's BulkWalk treats SNMP error statuses as successful completion.
func walkBulkPages(rootOID string, fn gosnmp.WalkFunc, getBulk func([]string, uint8, uint32) (*gosnmp.SnmpPacket, error), maxRepetitions uint32) error {
	root := normalizeOID(rootOID)
	cursor := root
	if maxRepetitions == 0 {
		maxRepetitions = 10
	}
	for {
		packet, err := getBulk([]string{cursor}, 0, maxRepetitions)
		if err != nil {
			return err
		}
		if packet == nil {
			return errors.New("SNMP response was empty")
		}
		if packet.Error != gosnmp.NoError {
			return &SnmpStatusError{Status: packet.Error, Index: packet.ErrorIndex}
		}
		if len(packet.Variables) == 0 {
			return nil
		}
		for _, pdu := range packet.Variables {
			if pdu.Type == gosnmp.EndOfMibView || pdu.Type == gosnmp.NoSuchObject || pdu.Type == gosnmp.NoSuchInstance {
				return nil
			}
			oid := normalizeOID(pdu.Name)
			if !strings.HasPrefix(oid, root+".") {
				return nil
			}
			if !oidIncreases(cursor, oid) {
				return fmt.Errorf("OID not increasing: %s >= %s", cursor, oid)
			}
			if err := fn(pdu); err != nil {
				return err
			}
			cursor = oid
		}
	}
}

// Compare arcs numerically: instance 10 follows instance 9.
func oidIncreases(previous, next string) bool {
	a, b := strings.Split(previous, "."), strings.Split(next, ".")
	for i := 0; i < len(a) && i < len(b); i++ {
		av, ae := strconv.ParseUint(a[i], 10, 32)
		bv, be := strconv.ParseUint(b[i], 10, 32)
		if ae != nil || be != nil {
			return false
		}
		if av != bv {
			return av < bv
		}
	}
	return len(a) < len(b)
}
