-- onedrive_device_state: counts of the Known Folder Move map and of each
-- library list, stored with the row (feature #13852 W6b, #13868).
--
-- The device list (`POST /devices/query`, projection `onedrive`) shows, sorts
-- and filters these counts. Reading them from the stored columns keeps that
-- work the same for every device: the JSON is read when the row is written,
-- never by a list request.
--
-- Each count is NULL when its folder map or list holds more entries than the
-- heartbeat accepts (apps/api/src/db/schema/onedriveStateBounds.ts, whose
-- ONEDRIVE_STATE_COUNT_SQL holds these expressions; onedriveStateBounds.test.ts
-- pins the two together). The heartbeat stores
-- such a field empty, so only a row written before it applied the bounds can
-- hold one; the list reads that count as blank. A folder map that is not an
-- object, or a list that is not an array, counts 0.
--
-- Adding the columns computes them once for every existing row.

ALTER TABLE public.onedrive_device_state
  ADD COLUMN IF NOT EXISTS kfm_folder_count integer GENERATED ALWAYS AS (
    CASE WHEN jsonb_array_length(jsonb_path_query_array(kfm_folder_states, 'strict $.*', '{}', true)) <= 64 THEN jsonb_array_length(jsonb_path_query_array(kfm_folder_states, 'strict $.*', '{}', true)) END
  ) STORED,
  ADD COLUMN IF NOT EXISTS kfm_redirected_count integer GENERATED ALWAYS AS (
    CASE WHEN jsonb_array_length(jsonb_path_query_array(kfm_folder_states, 'strict $.*', '{}', true)) <= 64 THEN jsonb_array_length(jsonb_path_query_array(kfm_folder_states, 'strict $.* ? (@ == "redirected")', '{}', true)) END
  ) STORED,
  ADD COLUMN IF NOT EXISTS mounted_library_count integer GENERATED ALWAYS AS (
    CASE WHEN jsonb_typeof(mounted_libraries) <> 'array' THEN 0 WHEN jsonb_array_length(mounted_libraries) <= 1000 THEN jsonb_array_length(mounted_libraries) END
  ) STORED,
  ADD COLUMN IF NOT EXISTS entitled_library_count integer GENERATED ALWAYS AS (
    CASE WHEN jsonb_typeof(entitled_libraries) <> 'array' THEN 0 WHEN jsonb_array_length(entitled_libraries) <= 1000 THEN jsonb_array_length(entitled_libraries) END
  ) STORED,
  ADD COLUMN IF NOT EXISTS drift_entry_count integer GENERATED ALWAYS AS (
    CASE WHEN jsonb_typeof(drift_entries) <> 'array' THEN 0 WHEN jsonb_array_length(drift_entries) <= 1000 THEN jsonb_array_length(drift_entries) END
  ) STORED;
