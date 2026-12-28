# Log Aggregation (Loki + Alloy)

Breeze production compose includes Loki and Grafana Alloy by default.

## Components

- Loki config: `monitoring/loki-config.yml`
- Alloy config: `monitoring/alloy-config.alloy`
- Grafana datasource: `monitoring/grafana/datasources.yml`

## Verify Ingestion

1. Ensure stack is deployed:

```bash
./scripts/prod/deploy.sh .env.prod
```

2. Validate Loki health:

```bash
curl -fsS http://127.0.0.1:${LOKI_PORT:-3100}/ready
```

3. Check Alloy is shipping (no port is published; read its log):

```bash
docker logs breeze-alloy 2>&1 | grep -E 'level=(error|warn)'
```

4. In Grafana Explore, use the Loki datasource and query:

```logql
{job="docker"}
```

Each stream carries `job="docker"`, `stream` (`stdout` or `stderr`) and `filename` (the container's log file, which contains the container ID).

## Common Troubleshooting Queries

```logql
{job="docker", stream="stderr"} |= "error"
{job="docker"} |= "[CRITICAL]"
{job="docker"} |= "tls"
```

## Operational Notes

- Alloy reads Docker JSON log files from `/var/lib/docker/containers` read-only and does not mount the Docker socket. It runs as root with every capability dropped, on a read-only root filesystem: owning the root-only log directories is enough to read them.
- Keep Loki retention aligned with your compliance policy.
- For long-term retention, ship Loki data to object storage.
