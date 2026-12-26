package heartbeat

import (
	"context"
	"errors"
	"net"
	"os"
	"sync"
	"time"
)

// Until Windows knows the hardware address of a name server on its own network, it
// keeps one datagram for it and drops the others. Go asks for A and AAAA at the same
// moment, so one question was lost and the check called a healthy server offline.

// lookupAddresses asks only for the records of the check. A name that has none of
// them but has the other kind exists: no records and no error.
func lookupAddresses(ctx context.Context, resolver *net.Resolver, hostname, recordType string) ([]string, error) {
	wanted, other := "ip4", "ip6"
	if recordType == "AAAA" {
		wanted, other = other, wanted
	}
	ips, err := resolver.LookupIP(ctx, wanted, hostname)
	if err != nil {
		if onlyOtherKind(err) {
			return nil, nil
		}
		if ctx.Err() != nil {
			return nil, err
		}
		if _, otherErr := resolver.LookupIP(ctx, other, hostname); otherErr == nil || onlyOtherKind(otherErr) {
			return nil, nil
		}
		return nil, err
	}
	records := make([]string, 0, len(ips))
	for _, ip := range ips {
		records = append(records, ip.String())
	}
	return records, nil
}

// onlyOtherKind: an address was found and is of the other kind. That is how Go
// answers for a literal address and for the hosts file.
func onlyOtherKind(err error) bool {
	var addrErr *net.AddrError
	return errors.As(err, &addrErr)
}

// dnsRepeatAfter is how long an answer may take before the question is sent again, or
// half of the time of the check, if that is less.
const dnsRepeatAfter = time.Second

// dialDNS opens a connection for one DNS exchange. Over UDP the question is repeated
// while there is no answer: Go sends it once and then waits 5 seconds, which is all
// the time that most checks have, so one lost datagram was enough for "offline".
func dialDNS(ctx context.Context, d *net.Dialer, network, address string, check time.Duration) (net.Conn, error) {
	conn, err := d.DialContext(ctx, network, address)
	if udp, ok := conn.(*net.UDPConn); err == nil && ok {
		return &repeatingUDP{UDPConn: udp, every: max(min(dnsRepeatAfter, check/2), 100*time.Millisecond)}, nil
	}
	return conn, err
}

// repeatingUDP sends the last question again when a read brings nothing for that
// long. The resolver takes the first answer and closes the socket.
type repeatingUDP struct {
	*net.UDPConn
	every    time.Duration
	mu       sync.Mutex
	question []byte
	deadline time.Time
}

func (c *repeatingUDP) SetDeadline(t time.Time) error {
	c.mu.Lock()
	c.deadline = t
	c.mu.Unlock()
	return c.UDPConn.SetDeadline(t)
}

func (c *repeatingUDP) Write(p []byte) (int, error) {
	c.mu.Lock()
	c.question = append(c.question[:0], p...)
	c.mu.Unlock()
	return c.UDPConn.Write(p)
}

func (c *repeatingUDP) Read(p []byte) (int, error) {
	for {
		c.mu.Lock()
		question, deadline := c.question, c.deadline
		c.mu.Unlock()
		wait := time.Now().Add(c.every)
		last := len(question) == 0 || !deadline.IsZero() && !wait.Before(deadline)
		if last {
			wait = deadline
		}
		if err := c.SetReadDeadline(wait); err != nil {
			return 0, err
		}
		n, err := c.UDPConn.Read(p)
		if last || !errors.Is(err, os.ErrDeadlineExceeded) {
			return n, err
		}
		// The answer to the first question may still come, so an error here ends nothing.
		_, _ = c.UDPConn.Write(question)
	}
}
