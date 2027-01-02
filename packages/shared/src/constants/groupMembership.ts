/**
 * Most devices one device group membership request names: group create with
 * `deviceIds`, `POST /device-groups/:id/devices` and
 * `POST /device-groups/:id/devices/remove`. Above it the API answers 400
 * `TOO_MANY_DEVICES`; the web sends larger sets in batches of this size.
 * Leaf module, no imports.
 */
export const BULK_GROUP_MEMBERSHIP_CAP = 500;
