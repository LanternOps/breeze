-- onedrive_device_state: counts of the Known Folder Move map and of each
-- library list, stored with the row (feature #13852 W6b, #13868).
--
-- The device list (`POST /devices/query`, projection `onedrive`) shows, sorts
-- and filters these counts. Reading them from the stored columns keeps that
-- work the same for every device: the JSON is read when the row is written,
-- never by a list request.
--
-- Each count is the exact number of entries. It is NULL when the stored value
-- is JSON null: the heartbeat stores a field over its bound that way, as
-- unknown (apps/api/src/db/schema/onedriveStateBounds.ts). A folder map that is
-- not an object, or a list that is not an array, counts 0. The expressions are
-- ONEDRIVE_STATE_COUNT_SQL in that file; onedriveStateBounds.test.ts pins the
-- two together.
--
-- Adding the five columns in one statement rewrites the table once (one row
-- per device) and computes them for every existing row.

ALTER TABLE public.onedrive_device_state
  ADD COLUMN IF NOT EXISTS kfm_folder_count integer GENERATED ALWAYS AS (
    CASE jsonb_typeof(kfm_folder_states) WHEN 'null' THEN NULL ELSE jsonb_array_length(jsonb_path_query_array(kfm_folder_states, 'strict $.*', '{}', true)) END
  ) STORED,
  ADD COLUMN IF NOT EXISTS kfm_redirected_count integer GENERATED ALWAYS AS (
    CASE jsonb_typeof(kfm_folder_states) WHEN 'null' THEN NULL ELSE jsonb_array_length(jsonb_path_query_array(kfm_folder_states, 'strict $.* ? (@ == "redirected")', '{}', true)) END
  ) STORED,
  ADD COLUMN IF NOT EXISTS mounted_library_count integer GENERATED ALWAYS AS (
    CASE jsonb_typeof(mounted_libraries) WHEN 'array' THEN jsonb_array_length(mounted_libraries) WHEN 'null' THEN NULL ELSE 0 END
  ) STORED,
  ADD COLUMN IF NOT EXISTS entitled_library_count integer GENERATED ALWAYS AS (
    CASE jsonb_typeof(entitled_libraries) WHEN 'array' THEN jsonb_array_length(entitled_libraries) WHEN 'null' THEN NULL ELSE 0 END
  ) STORED,
  ADD COLUMN IF NOT EXISTS drift_entry_count integer GENERATED ALWAYS AS (
    CASE jsonb_typeof(drift_entries) WHEN 'array' THEN jsonb_array_length(drift_entries) WHEN 'null' THEN NULL ELSE 0 END
  ) STORED;
