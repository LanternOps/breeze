package discovery

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sort"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
)

// PortRange defines a range of ports to scan.
type PortRange struct {
	Start int
	End   int
}

// ScanPorts scans TCP ports for the provided targets. It returns the open ports, and the
// hosts on which a port could not be tried.
func ScanPorts(targets []net.IP, portRanges []PortRange, timeout time.Duration, workers int) (map[string][]OpenPort, map[string]bool) {
	return scanPortsWith(context.Background(), nil, targets, portRanges, timeout, workers)
}

// scanPortsWith stops when ctx is done; what it returns then is incomplete.
func scanPortsWith(ctx context.Context, b *netguard.Binding, targets []net.IP, portRanges []PortRange, timeout time.Duration, workers int) (map[string][]OpenPort, map[string]bool) {
	results, missed := make(map[string][]OpenPort), make(map[string]bool)
	if len(targets) == 0 || len(portRanges) == 0 {
		return results, missed
	}
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	if workers <= 0 {
		workers = 128
	}

	jobs := make(chan portJob)
	var wg sync.WaitGroup
	var mu sync.Mutex

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for job := range jobs {
				open, known := false, false
				runProbe("discovery.portWorker", b != nil, func() {
					open, known = tryPort(ctx, b, job.IP.String(), job.Port, timeout)
				})
				if open {
					service := identifyService(job.Port)
					mu.Lock()
					results[job.IP.String()] = append(results[job.IP.String()], OpenPort{Port: job.Port, Service: service})
					mu.Unlock()
				} else if !known {
					mu.Lock()
					missed[job.IP.String()] = true
					mu.Unlock()
				}
			}
		}()
	}

produce:
	for _, target := range targets {
		for _, portRange := range portRanges {
			for port := portRange.Start; port <= portRange.End; port++ {
				select {
				case jobs <- portJob{IP: target, Port: port}:
				case <-ctx.Done():
					break produce
				}
			}
		}
	}
	close(jobs)

	wg.Wait()

	for ip := range results {
		ports := results[ip]
		sort.Slice(ports, func(i, j int) bool { return ports[i].Port < ports[j].Port })
		results[ip] = ports
	}

	fmt.Printf("[Discovery] Port scan completed: %d targets\n", len(targets))
	return results, missed
}

type portJob struct {
	IP   net.IP
	Port int
}

// tryPort connects once. known is false when the port was not really tried: the end of
// the pass, the guard or this computer is why there was no connection.
func tryPort(ctx context.Context, b *netguard.Binding, ip string, port int, timeout time.Duration) (open, known bool) {
	if !mayProbe(ctx, b, timeout) {
		return false, false
	}
	var report context.Context
	if b != nil {
		_, report = b.Reported()
	}
	cut := false
	if end, ok := ctx.Deadline(); ok && time.Until(end) < timeout {
		timeout, cut = time.Until(end), true
		if timeout <= 0 { // no timeout would be no limit
			return false, false
		}
	}
	conn, err := openers.dialTCP(ctx, b, net.JoinHostPort(ip, strconv.Itoa(port)), timeout)
	if err != nil {
		return false, !cut && ctx.Err() == nil && (report == nil || report.Err() == nil) && saysClosed(err)
	}
	_ = conn.Close()
	return true, true
}

// saysClosed tells what a closed port or an absent host gives from a failure of this
// computer, such as no free socket or no network.
func saysClosed(err error) bool {
	if isTimeout(err) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.EHOSTDOWN) {
		return true
	}
	number, _ := errors.AsType[syscall.Errno](err)
	switch number { // Windows: timed out, refused, host down, host unreachable
	case 10060, 10061, 10064, 10065:
		return true
	}
	return false
}

func identifyService(port int) string {
	switch port {
	case 22:
		return "ssh"
	case 23:
		return "telnet"
	case 25:
		return "smtp"
	case 53:
		return "dns"
	case 80:
		return "http"
	case 110:
		return "pop3"
	case 135:
		return "rpc"
	case 139:
		return "netbios-ssn"
	case 143:
		return "imap"
	case 161:
		return "snmp"
	case 443:
		return "https"
	case 445:
		return "smb"
	case 465:
		return "smtps"
	case 587:
		return "smtp"
	case 631:
		return "ipp"
	case 993:
		return "imaps"
	case 995:
		return "pop3s"
	case 1433:
		return "mssql"
	case 1521:
		return "oracle"
	case 2049:
		return "nfs"
	case 3306:
		return "mysql"
	case 3389:
		return "rdp"
	case 5432:
		return "postgres"
	case 5672:
		return "amqp"
	case 5985:
		return "winrm"
	case 5986:
		return "winrm"
	case 6379:
		return "redis"
	case 8080:
		return "http-alt"
	case 8443:
		return "https-alt"
	case 9100:
		return "printer"
	default:
		return ""
	}
}
