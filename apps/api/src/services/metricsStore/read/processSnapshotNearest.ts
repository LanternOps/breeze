import { sql, type SQL } from 'drizzle-orm';

/**
 * A LATERAL subquery: the process sample nearest the middle of a five-minute
 * bucket, taken from 5 minutes before to 10 minutes after the bucket's start
 * (`anchor`, naive UTC), reduced to its top 3 processes by `dimension`.
 *
 * The arguments are columns of the outer row, so the sample belongs to that
 * row's device and the caller's query carries the org filter. Not
 * `processSnapshot`, which takes the newest sample at or before an instant.
 */
export function processSnapshotNearest(outer: { deviceId: SQL; anchor: SQL; dimension: SQL }): SQL {
  const { deviceId, dimension } = outer;
  const anchorTz = sql`(${outer.anchor} AT TIME ZONE 'UTC')`;
  return sql`
    SELECT jsonb_build_object(
      'sampledAt', to_char(s."timestamp" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'dimension', ${dimension},
      'processes', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'name', picked.value ->> 'name',
            'pid', (picked.value ->> 'pid')::numeric::integer,
            'value', (picked.value ->> ${dimension})::double precision
          )
          ORDER BY (picked.value ->> ${dimension})::double precision DESC
        )
        FROM (
          SELECT proc.value
          FROM jsonb_array_elements(s.top_processes) AS proc(value)
          WHERE jsonb_typeof(proc.value -> ${dimension}) = 'number'
          ORDER BY (proc.value ->> ${dimension})::double precision DESC
          LIMIT 3
        ) picked
      ), '[]'::jsonb)
    ) AS snap
    FROM device_process_samples s
    WHERE s.device_id = ${deviceId}
      AND s."timestamp" >= ${anchorTz} - interval '5 minutes'
      AND s."timestamp" <= ${anchorTz} + interval '10 minutes'
    ORDER BY abs(extract(epoch FROM (s."timestamp" - (${anchorTz} + interval '150 seconds'))))
    LIMIT 1
  `;
}
