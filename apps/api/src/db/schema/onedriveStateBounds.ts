/**
 * Bounds on the OneDrive state an agent reports in its heartbeat
 * (`onedriveDeviceState`, stored in `onedrive_device_state`), and the stored
 * counts of that state.
 *
 * Ingest (`routes/agents/schemas.ts`): a folder map or list over its bound
 * (entries, or a string in it over its length), of another shape, or sent as
 * null is stored as JSON `null`: unknown. It replaces what the row held for that field, and the rest of the
 * report is stored. A version over its length is stored as no version.
 *
 * Stored counts (`ONEDRIVE_STATE_COUNT_SQL`, generated columns added by
 * migration `2027-02-19-230000-onedrive-device-state-counts.sql`): each is the
 * exact entry count of its map or list, NULL when the stored value is JSON
 * `null` (unknown), and 0 for any other value that is not an object (the map)
 * or an array (a list). No bound is applied to a stored count: a row written
 * before the heartbeat applied these bounds reads its true count.
 *
 * What shipped agents send (`agent/internal/onedrivehelper`: `Apply`,
 * `readDeviceState`, `ComputeDrift`):
 * - the folder map: read from the first signed-in session only, exactly three
 *   folders (Desktop, Documents, Pictures), each `redirected`,
 *   `not_redirected` or `unknown`;
 * - entitled libraries: the ids of the policy libraries applied in any
 *   session, deduplicated across sessions, so at most the 100 libraries a
 *   OneDrive policy holds, however many sessions are active;
 * - drift entries: at most one per applied library (deduplicated the same
 *   way), so at most 100, each `{ libraryId, displayName, reason }`;
 * - mounted libraries: the union, over every active session, of the synced
 *   folder paths of that session's primary business account, with no cap.
 *   Worst case: 200 concurrent sessions on one multi-session host × 50 synced
 *   folders per account = 10,000 paths; the bound doubles that.
 */

/** Folders of the Known Folder Move map. Agents send three. */
export const ONEDRIVE_KFM_FOLDERS_MAX = 64;
/** Length of a folder name in the map. Agents send `Desktop`, `Documents`, `Pictures`. */
export const ONEDRIVE_KFM_FOLDER_NAME_MAX = 256;
/** Length of a folder's state. Agents send `redirected`, `not_redirected`, `unknown`. */
export const ONEDRIVE_KFM_STATE_MAX = 64;

/** Mounted libraries: 200 sessions × 50 synced folders = 10,000, doubled. */
export const ONEDRIVE_MOUNTED_LIBRARIES_MAX = 20_000;
/** Entitled libraries. Deduplicated across sessions; a policy holds at most 100. */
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

/** The values of the folder map, as a JSON array (empty for anything that is not an object). */
const KFM_VALUES = "jsonb_path_query_array(kfm_folder_states, 'strict $.*', '{}', true)";
/** The map's values that are `"redirected"`. */
const KFM_REDIRECTED = "jsonb_path_query_array(kfm_folder_states, 'strict $.* ? (@ == \"redirected\")', '{}', true)";

/** A list's exact length; NULL for JSON null (unknown), 0 for anything else that is not an array. */
const listCount = (column: string): string =>
  `CASE jsonb_typeof(${column}) WHEN 'array' THEN jsonb_array_length(${column}) WHEN 'null' THEN NULL ELSE 0 END`;

/**
 * The expression of each stored count column of `onedrive_device_state`
 * (`GENERATED ALWAYS AS (...) STORED`). Postgres computes them when a row is
 * written, so a reader of a count never reads the JSON.
 */
export const ONEDRIVE_STATE_COUNT_SQL = {
  kfm_folder_count:
    `CASE jsonb_typeof(kfm_folder_states) WHEN 'null' THEN NULL ELSE jsonb_array_length(${KFM_VALUES}) END`,
  kfm_redirected_count:
    `CASE jsonb_typeof(kfm_folder_states) WHEN 'null' THEN NULL ELSE jsonb_array_length(${KFM_REDIRECTED}) END`,
  mounted_library_count: listCount('mounted_libraries'),
  entitled_library_count: listCount('entitled_libraries'),
  drift_entry_count: listCount('drift_entries'),
} as const;
