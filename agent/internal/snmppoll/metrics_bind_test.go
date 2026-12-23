package snmppoll

import (
	"reflect"
	"sync/atomic"
	"testing"
	"time"
)

func TestClientConfig_CarriesTheSocketBinding(t *testing.T) {
	device := SNMPDevice{IP: "192.168.1.20", Port: 161, Auth: SNMPAuth{Community: "fixture"}, Retries: 2}
	plain := device.ClientConfig()
	if !reflect.DeepEqual(plain, SNMPClientConfig{Target: "192.168.1.20", Port: 161, Auth: SNMPAuth{Community: "fixture"}, Retries: 2}) {
		t.Fatalf("an unbound device is not as before: %+v", plain)
	}
	device.Bind = func(c SNMPClientConfig) SNMPClientConfig {
		if !reflect.DeepEqual(c, plain) {
			t.Errorf("got %+v", c)
		}
		c.LocalAddr = "192.168.1.57:0"
		return c
	}
	if got := device.ClientConfig(); got.LocalAddr != "192.168.1.57:0" || got.Target != "192.168.1.20" {
		t.Fatalf("%+v", got)
	}
}

// Every packet of a poll goes through the binding, and MaxDuration is measured by the
// device's clock.
func TestCollectMetrics_UsesTheBindingAndTheClock(t *testing.T) {
	sink := newUDPSink(t)
	var sent, looks atomic.Int32
	_, err := CollectMetrics(SNMPDevice{IP: "127.0.0.1", Port: sink.port(), OIDs: []string{"1.3.6.1.2.1.1.5.0"}, Timeout: 20 * time.Millisecond, Retries: 1,
		Bind: func(c SNMPClientConfig) SNMPClientConfig {
			c.LocalAddr = "127.0.0.1:0"
			c.BeforeSend = func() error { sent.Add(1); return nil }
			return c
		},
		Clock: func() time.Time { looks.Add(1); return time.Now() }})
	if err == nil || sent.Load() != 2 {
		t.Fatal(err, sent.Load())
	}
	sink.firstSource(t)
	_, err = CollectMetrics(SNMPDevice{IP: "127.0.0.1", Port: sink.port(), Specs: []OIDSpec{{OID: "1.3.6.1.2.1.2", Mode: ModeWalk}}, Timeout: 20 * time.Millisecond, Retries: 1,
		Clock: func() time.Time { looks.Add(1); return time.Now() }})
	if err != nil || looks.Load() == 0 {
		t.Fatal(err, looks.Load())
	}
}
