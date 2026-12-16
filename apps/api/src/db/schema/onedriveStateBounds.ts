/**
 * Bounds on the OneDrive state an agent reports in its heartbeat
 * (`onedriveDeviceState`, stored in `onedrive_device_state`).
 *
 * The heartbeat schema (`routes/agents/schemas.ts`) drops a field over its
 * bound and keeps the rest of the report. The stored count columns of
 * `onedrive_device_state` (`ONEDRIVE_STATE_COUNT_SQL` below, added by migration
 * `2027-02-19-170000-onedrive-device-state-counts.sql`) use the same entry bounds: a folder map or a list stored with more entries
 * than its bound (a row written before the heartbeat applied them) counts as
 * NULL, which the device list reads as blank.
 *
 * What shipped agents send (`agent/internal/onedrivehelper`, `readDeviceState`):
 * - the folder map: exactly three folders (Desktop, Documents, Pictures), each
 *   `redirected`, `not_redirected` or `unknown`;
 * - entitled libraries: the ids of the policy's libraries the agent applies,
 *   deduplicated, so at most the 100 libraries a OneDrive policy holds;
 * - drift entries: at most one per applied library, so at most 100, each
 *   `{ libraryId, displayName, reason }`;
 * - mounted libraries: the union of every signed-in business account's synced
 *   folders over all sessions, policy libraries and the user's own alike.
 *
 * The bounds stay well above that, so no shipped agent's report is dropped.
 * A change to an entry bound needs a new migration for the stored counts
 * (`onedriveStateBounds.test.ts` pins the migration to `ONEDRIVE_STATE_COUNT_SQL`).
 */

/** Folders of the Known Folder Move map. Agents send three. */
export const ONEDRIVE_KFM_FOLDERS_MAX = 64;
/** Length of a folder name in the map. Agents send `Desktop`, `Documents`, `Pictures`. */
export const ONEDRIVE_KFM_FOLDER_NAME_MAX = 256;
/** Length of a folder's state. Agents send `redirected`, `not_redirected`, `unknown`. */
export const ONEDRIVE_KFM_STATE_MAX = 64;

/** Mounted libraries (synced folders). */
export const ONEDRIVE_MOUNTED_LIBRARIES_MAX = 1000;
/** Entitled libraries. A policy holds at most 100. */
export const ONEDRIVE_ENTITLED_LIBRARIES_MAX = 1000;
/** Drift entries. At most one per applied library, so at most 100. */
export const ONEDRIVE_DRIFT_ENTRIES_MAX = 1000;

/** Length of a mounted folder path or an entitled library id (a policy's library id holds at most 1024). */
export const ONEDRIVE_LIBRARY_STRING_MAX = 1024;

/** Keys of one drift entry. Agents send three (`libraryId`, `displayName`, `reason`). */
export const ONEDRIVE_DRIFT_ENTRY_KEYS_MAX = 16;
/** Length of a drift entry's key. */
export const ONEDRIVE_DRIFT_KEY_MAX = 64;
/** Length of a drift entry's value (a library id holds at most 1024, a display name 255). */
export const ONEDRIVE_DRIFT_VALUE_MAX = 1024;

/** The entries of the folder map, as a JSON array (empty for anything that is not an object). */
const KFM_VALUES = "jsonb_path_query_array(kfm_folder_states, 'strict $.*', '{}', true)";

/** A list's length; 0 for anything that is not an array, NULL over `max`. */
const listCount = (column: string, max: number): string =>
  `CASE WHEN jsonb_typeof(${column}) <> 'array' THEN 0 WHEN jsonb_array_length(${column}) <= ${max} THEN jsonb_array_length(${column}) END`;

/**
 * The expression of each stored count column of `onedrive_device_state`
 * (`GENERATED ALWAYS AS (...) STORED`). Postgres computes them when a row is
 * written, so a reader of a count never reads the JSON. Over its entry bound a
 * count is NULL.
 */
export const ONEDRIVE_STATE_COUNT_SQL = {
  kfm_folder_count:
    `CASE WHEN jsonb_array_length(${KFM_VALUES}) <= ${ONEDRIVE_KFM_FOLDERS_MAX} THEN jsonb_array_length(${KFM_VALUES}) END`,
  kfm_redirected_count:
    `CASE WHEN jsonb_array_length(${KFM_VALUES}) <= ${ONEDRIVE_KFM_FOLDERS_MAX} `
    + `THEN jsonb_array_length(jsonb_path_query_array(kfm_folder_states, 'strict $.* ? (@ == "redirected")', '{}', true)) END`,
  mounted_library_count: listCount('mounted_libraries', ONEDRIVE_MOUNTED_LIBRARIES_MAX),
  entitled_library_count: listCount('entitled_libraries', ONEDRIVE_ENTITLED_LIBRARIES_MAX),
  drift_entry_count: listCount('drift_entries', ONEDRIVE_DRIFT_ENTRIES_MAX),
} as const;
