#!/usr/bin/env bash
# Hyper-V cells (phase 2): on a Hyper-V host enrolled in the lab, discover VMs, back up ONE small VM
# on demand, restore it as a new VM (generateNewId), boot it and confirm the guest heartbeat. H3/H4 repeat
# that with the checkpoint method (skipped when the rollout flag is off for the org). Any failed assertion
# exits non-zero.
#
#   LAB_HV_SSH=user@host VM=<vm name> [REQUIRE_CHECKPOINT=1] cells-hyperv.sh
# Expects lab-state.json with devKit (the host's device id) and the host reachable over SSH (PowerShell).
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
export LAB_API=${LAB_API:-http://localhost:33940/api/v1} LAB_STATE=${LAB_STATE:-$HOME/breeze-assurance/lab-state.json}
L=scripts/backup-assurance/lab.sh
H=${LAB_HV_SSH:?set LAB_HV_SSH=user@host for the Hyper-V host}
VM=${VM:?set VM=<name of the VM to back up>}
R=$HOME/breeze-assurance/phase2; mkdir -p "$R"
DEV=$(jq -r .devKit "$LAB_STATE")
hsh() { ssh -o BatchMode=yes -o ConnectTimeout=10 "$H" "powershell -NoProfile -Command \"$1\"" 2>/dev/null; }
say() { echo; echo "### $*"; }
jobid() { jq -r '.data.backupJobId // .backupJobId // .jobId // .data.jobId // .id // .data.id // empty'; }
restorejobid() { jq -r '.data.restoreJobId // .restoreJobId // empty'; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# Source VM identity on the host (must differ from every restored copy).
SRC_ID=$(hsh "(Get-VM '${VM}').Id.Guid" | tr -d '\r[:space:]')
[ -n "$SRC_ID" ] || fail "cannot read source VM '$VM' Id on the host"

# backup_cell <label> <method or ""> <expected backupKind>; sets J and SNAP.
backup_cell() {
  local label=$1 method=$2 kind=$3 body resp out snaprow got
  body=$(jq -cn --arg d "$DEV" --arg v "$VM" --arg m "$method" \
    '{deviceId:$d,vmName:$v,consistencyType:"application"} + (if $m != "" then {method:$m} else {} end)')
  resp=$($L api POST /backup/hyperv/backup "$body") || fail "$label backup request rejected: $resp"
  echo "$resp" | head -c 300; echo
  J=$(echo "$resp" | jobid); [ -n "$J" ] || fail "$label: no job id in response"
  out=$($L wait-job-ok "$J" 5400) || { echo "$out" | head -c 600 >&2; fail "$label job $J did not complete"; }
  echo "$out" | tee "$R/hv-$label-job.json" | jq -c '{id,status,backupType,snapshotId,fileCount,totalSize,transferredSize,errorLog:(.errorLog|tostring|.[:300])}'
  # The snapshot this job created, not "the first non-file snapshot".
  snaprow=$($L snapshots "$DEV" | jq -c --arg j "$J" 'select(.jobId==$j)' | head -1)
  [ -n "$snaprow" ] || fail "$label: no snapshot with jobId $J"
  SNAP=$(echo "$snaprow" | jq -r .id); got=$(echo "$snaprow" | jq -r '.backupKind // empty')
  echo "$label snapshot row: $SNAP backupKind=$got"
  [ "$got" = "$kind" ] || fail "$label: backupKind is '$got', expected '$kind'"
}

# restore_cell <label> <new vm name> <snapshot id>: restore as a new VM, then assert on the host that the
# VM exists, is a different VM than the source, was created after the request, and heartbeats Ok* in 300 s.
restore_cell() {
  local label=$1 name=$2 snap=$3 t0 resp rj out v
  t0=$(hsh "(Get-Date).ToUniversalTime().ToString('o')" | tr -d '\r[:space:]')
  [ -n "$t0" ] || fail "$label: cannot read the host clock"
  resp=$($L api POST /backup/hyperv/restore "$(jq -cn --arg d "$DEV" --arg s "$snap" --arg v "$name" '{deviceId:$d,snapshotId:$s,vmName:$v,generateNewId:true}')") \
    || fail "$label restore request rejected: $resp"
  echo "$resp" | head -c 300; echo
  rj=$(echo "$resp" | restorejobid); [ -n "$rj" ] || fail "$label: no restoreJobId in response"
  out=$($L wait-restore-ok "$rj" 5400) || { echo "$out" | head -c 600 >&2; fail "$label restore $rj did not complete"; }
  echo "$out" | tee "$R/hv-$label-restore.json" | jq -c '{status,errorSummary,restoredFiles,restoredSize}'
  say "$label verify: $name exists, is a new VM, created after the request, heartbeats"
  v=$(hsh "\$v = Get-VM '$name' -ErrorAction SilentlyContinue; if (-not \$v) { 'EXISTS=no' } else { 'EXISTS=yes'; \"ID=\$(\$v.Id.Guid)\"; \"NEWER=\$(\$v.CreationTime.ToUniversalTime() -gt ([DateTimeOffset]::Parse('$t0')).UtcDateTime)\"; Start-VM \$v -ErrorAction Stop; \$hb = ''; \$end = (Get-Date).AddSeconds(300); while ((Get-Date) -lt \$end) { \$hb = [string](Get-VMIntegrationService \$v -Name Heartbeat).PrimaryStatusDescription; if (\$hb -like 'Ok*') { break }; Start-Sleep 5 }; \"HB=\$hb\" }" | tr -d '\r')
  echo "$v" | tee "$R/hv-$label-verify.txt"
  echo "$v" | grep -qx 'EXISTS=yes' || fail "$label: VM '$name' not found on the host"
  [ "$(echo "$v" | sed -n 's/^ID=//p')" != "$SRC_ID" ] || fail "$label: restored VM has the source VM's Id"
  echo "$v" | grep -qx 'NEWER=True' || fail "$label: VM CreationTime is not after the restore request"
  echo "$v" | grep -q '^HB=Ok' || fail "$label: heartbeat did not reach Ok* within 300 s"
}

say "H0 discover VMs on the host"
$L api POST "/backup/hyperv/discover/$DEV" '{}' | head -c 400; echo; sleep 30
$L api GET "/backup/hyperv/vms?deviceId=$DEV" | tee "$R/hv-vms.json" | jq -c '(.vms // .data // .)[] | {name:(.vmName // .name),state,generation}' 2>/dev/null | head -8

say "H1 on-demand backup of $VM (application-consistent export)"
backup_cell H1 export hyperv_export

say "H2 restore as a new VM ${VM}-restored"
restore_cell H2 "${VM}-restored" "$SNAP"

say "H3 on-demand backup of $VM (checkpoint method)"
AVAIL=$($L api GET /backup/hyperv/checkpoint-availability) || fail "H3: availability route failed: $AVAIL"
AVAILABLE=$(echo "$AVAIL" | jq -r '.data.available | if type == "boolean" then tostring else "invalid" end')
[ "$AVAILABLE" != invalid ] || fail "H3: availability route gave no boolean data.available: $AVAIL"
# REQUIRE_CHECKPOINT=1 (a certification run) turns the skip into a failure.
if [ "$AVAILABLE" = false ] && [ "${REQUIRE_CHECKPOINT:-0}" = 1 ]; then
  fail "H3: REQUIRE_CHECKPOINT=1 but the checkpoint method is not available for this org: $AVAIL"
fi
if [ "$AVAILABLE" = true ]; then
  backup_cell H3 checkpoint hyperv_checkpoint
  H3_SNAP=$SNAP
  say "H4 restore the checkpoint snapshot as ${VM}-cp-restored"
  restore_cell H4 "${VM}-cp-restored" "$H3_SNAP"
else
  echo "SKIP H3/H4: checkpoint method is not available for this device's org (rollout flag off); availability=$AVAIL"
  CP_RESULT=SKIPPED
fi
echo; echo "### DONE hyperv (H1/H2 passed; H3/H4: ${CP_RESULT:-passed})"
