#!/usr/bin/env bash
# load-tests/perf/sample.sh — KPI sampler for one perf run (scaling W07, #8146).
#   sample.sh <out.csv>
# Every ${INTERVAL:-10} s until killed (or ${MAX_SAMPLES} rows when set) appends:
#   ts,cpu_seconds,xact_commit,ws_connections,elu,lag_max,pool_waiting,scrape_ok
# Reads /metrics/scrape INSIDE the stack's api container (needs METRICS_SCRAPE_TOKEN
# set for the stack) and xact_commit from the stack's Postgres, the same way
# agentsim/admission-watch.sh does. A failed scrape or query writes scrape_ok=0
# (missing values are NaN); the comparator rejects a window edge on such a row.
# Next to it, <out minus .csv>.contexts.csv gets one row per breeze_db_contexts_total
# series per sample (ts,label,scope,count) for the per-label transaction breakdown (#13611).
set -euo pipefail

OUT="${1:-}"
[ -n "$OUT" ] || { echo "usage: sample.sh <out.csv>" >&2; exit 64; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
DESC="$REPO/.breeze-stack.json"
[ -f "$DESC" ] || { echo "sample.sh: no $DESC; run pnpm wt-stack up" >&2; exit 1; }
PROJECT="$(jq -r .project "$DESC")"
PG="$(jq -r .pgContainer "$DESC")"
API="$(docker ps --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.service=api --format '{{.Names}}' | head -n1)"
[ -n "$API" ] || { echo "sample.sh: no api container for $PROJECT" >&2; exit 1; }

INTERVAL="${INTERVAL:-10}"
MAX_SAMPLES="${MAX_SAMPLES:-}"
SLEEP_PID=""
trap '[ -n "$SLEEP_PID" ] && kill "$SLEEP_PID" 2>/dev/null; exit 0' TERM INT

echo "ts,cpu_seconds,xact_commit,ws_connections,elu,lag_max,pool_waiting,scrape_ok" >"$OUT"
CTX_OUT="${OUT%.csv}.contexts.csv"
echo "ts,label,scope,count" >"$CTX_OUT"

n=0
while true; do
  SCRAPE="$(docker exec "$API" node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||3001)+'/metrics/scrape',{headers:{authorization:'Bearer '+process.env.METRICS_SCRAPE_TOKEN}}).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>{})" 2>/dev/null || true)"
  XACT="$(docker exec -i "$PG" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA' 2>/dev/null <<'SQL' | tr -d '[:space:]' || true
SELECT xact_commit FROM pg_stat_database WHERE datname = current_database();
SQL
)"
  # Value of an unlabelled series, or NaN.
  m() { awk -v n="$1" '$1==n {print $2; f=1; exit} END {if(!f) print "NaN"}' <<<"$SCRAPE"; }
  # Sum of every labelled sample of a series, or NaN when none is present.
  msum() { awk -v n="$1" 'index($1, n"{")==1 {s+=$2; f=1} END {if(f) printf "%.15g\n", s; else print "NaN"}' <<<"$SCRAPE"; }
  CPU="$(msum breeze_process_cpu_seconds_total)"
  case "$XACT" in ''|*[!0-9]*) XACT="NaN" ;; esac
  FIELDS="$CPU,$XACT,$(m breeze_agent_ws_connections),$(m breeze_nodejs_eventloop_utilization),$(m breeze_nodejs_eventloop_lag_max_seconds),$(m breeze_db_pool_admission_waiting)"
  # Any missing value makes the row unusable at a window edge.
  case "$FIELDS" in *NaN*) OK=0 ;; *) OK=1 ;; esac
  NOW="$(date -u +%FT%TZ)"
  echo "$NOW,$FIELDS,$OK" >>"$OUT"
  # Informational (#13611): a comma in a label becomes ';' so the CSV stays well-formed.
  awk -v ts="$NOW" '
    index($1, "breeze_db_contexts_total{")==1 {
      if (!match($0, /label="[^"]*"/)) next
      l = substr($0, RSTART + 7, RLENGTH - 8)
      if (!match($0, /scope="[^"]*"/)) next
      sc = substr($0, RSTART + 7, RLENGTH - 8)
      n = $NF
      if (n !~ /^[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/) next
      gsub(/,/, ";", l); gsub(/,/, ";", sc)
      printf "%s,%s,%s,%.15g\n", ts, l, sc, n
    }' <<<"$SCRAPE" >>"$CTX_OUT" || echo "sample.sh: context counter extraction failed at $NOW (breakdown only)" >&2
  n=$((n + 1))
  if [ -n "$MAX_SAMPLES" ] && [ "$n" -ge "$MAX_SAMPLES" ]; then break; fi
  sleep "$INTERVAL" &
  SLEEP_PID=$!
  wait "$SLEEP_PID" || true
  SLEEP_PID=""
done
