// What one device list request may name. Leaf module.

/** The most projections one `include` of `POST /devices/query` names. */
export const MAX_PROJECTIONS = 8;
/** The most page-specific columns one `POST /devices/query/export` names. */
export const DEVICE_LIST_EXPORT_MAX_PROJECTION_COLUMNS = 64;

/**
 * What servers of the release before take. `GET /devices/query/fields` answers
 * these until every server of an updating installation takes the limits above.
 */
export const DEVICE_LIST_NARROW_MAX_PROJECTIONS = 3;
export const DEVICE_LIST_NARROW_EXPORT_MAX_PROJECTION_COLUMNS = 24;
