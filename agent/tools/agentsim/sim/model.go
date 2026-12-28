package sim

import "time"

func perMinuteOf(d time.Duration) float64 {
	if d <= 0 {
		return 0
	}
	return float64(time.Minute) / float64(d)
}

// ExpectedPerAgentMinute is the steady-state request rate per route that c
// implies for one agent. Streams gated on the heartbeat tick fire when
// `now.Sub(last) > period` with `now` read after the heartbeat returns, so a
// period that is a whole number of ticks fires on tick n or n+1 about equally
// often: mean interval period + tick/2. crawlConfigAbsent is true when the
// stack answers crawl-config only with back-off statuses (404 module not
// loaded; 503 loaded but disabled), after which the agent stops polling for
// 6 h (404) or 30-60 min (503/403).
func ExpectedPerAgentMinute(c Cadence, crawlConfigAbsent bool) map[string]float64 {
	gated := func(p time.Duration) float64 {
		if p <= 0 || c.Heartbeat <= 0 {
			return 0
		}
		return perMinuteOf(p + c.Heartbeat/2)
	}
	m := map[string]float64{
		RouteHeartbeat:     perMinuteOf(c.Heartbeat),
		RouteUnifi:         perMinuteOf(unifiInterval(c)),
		RouteProcessSample: perMinuteOf(c.ProcessSample),
		RouteSecurity:      gated(c.Security),
		RouteSessions:      gated(c.Sessions),
		RoutePosture:       gated(c.Posture),
		RouteEventLogs:     gated(c.EventLogs),
		RouteCrawlConfig:   0,
	}
	for _, r := range InventoryBatchRoutes {
		m[r] = gated(c.Inventory)
	}
	if !crawlConfigAbsent {
		m[RouteCrawlConfig] = perMinuteOf(crawlConfigInterval(c))
	}
	return m
}

// unifiInterval is the mean unifi-collectors interval of an agent with no
// collectors, which is what a simulated agent is: the idle interval when the
// profile has one (its ±25 % jitter is symmetric), else the fixed poll.
func unifiInterval(c Cadence) time.Duration {
	if c.UnifiPoll <= 0 { // disabled: the loop sends nothing
		return 0
	}
	if c.UnifiIdle > 0 {
		return c.UnifiIdle
	}
	return c.UnifiPoll
}

// crawlConfigInterval is the mean crawl-config interval the model expects.
//
// Known approximation: the real loop evaluates its next fetch on a 60 s ticker,
// so its mean interval is a little above the nominal one; the sim waits the
// jittered interval exactly and so sends slightly more than a real agent.
func crawlConfigInterval(c Cadence) time.Duration {
	if c.CrawlConfig <= 0 { // disabled: the loop sends nothing
		return 0
	}
	if c.CrawlConfigFromServer && c.CrawlConfigServer > 0 {
		return c.CrawlConfigServer
	}
	return c.CrawlConfig
}
