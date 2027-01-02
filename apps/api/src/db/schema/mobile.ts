import { pgTable, uuid, varchar, text, timestamp, boolean, jsonb, pgEnum, index } from 'drizzle-orm/pg-core';
import { users } from './users';
import { alertSeverityEnum } from './alerts';

export const devicePlatformEnum = pgEnum('device_platform', ['ios', 'android']);

export const mobileDeviceStatusEnum = pgEnum('mobile_device_status', ['active', 'blocked']);

export const mobileDevices = pgTable('mobile_devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  deviceId: varchar('device_id', { length: 255 }).notNull().unique(),
  // The app installation that registered the row. Usually equal to deviceId; not
  // when the row had to take another id (services/mobileDeviceIdentity.ts). NULL:
  // the caller named none, or the row was last registered before this column.
  installationId: varchar('installation_id', { length: 255 }),
  platform: devicePlatformEnum('platform').notNull(),
  model: varchar('model', { length: 255 }),
  osVersion: varchar('os_version', { length: 100 }),
  appVersion: varchar('app_version', { length: 50 }),
  fcmToken: text('fcm_token'),
  apnsToken: text('apns_token'),
  notificationsEnabled: boolean('notifications_enabled').notNull().default(true),
  alertSeverities: alertSeverityEnum('alert_severities').array().notNull().default([]),
  quietHours: jsonb('quiet_hours'),
  lastActiveAt: timestamp('last_active_at'),
  // Lifecycle: a device can be soft-blocked (lost-phone revocation, admin
  // takeover). Blocked rows stay for audit; re-pairing creates a fresh row
  // with a new deviceId. See migration 2026-05-07-mobile-device-and-oauth-
  // lifecycle.sql for the schema rationale.
  status: mobileDeviceStatusEnum('status').notNull().default('active'),
  blockedAt: timestamp('blocked_at', { withTimezone: true }),
  blockedByUserId: uuid('blocked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  blockedReason: text('blocked_reason'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (t) => ({
  userStatusIdx: index('mobile_devices_user_status_idx').on(t.userId, t.status),
}));

export const pushNotifications = pgTable('push_notifications', {
  id: uuid('id').primaryKey().defaultRandom(),
  mobileDeviceId: uuid('mobile_device_id').notNull().references(() => mobileDevices.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: varchar('title', { length: 255 }).notNull(),
  body: text('body'),
  data: jsonb('data'),
  platform: devicePlatformEnum('platform').notNull(),
  messageId: varchar('message_id', { length: 255 }),
  status: varchar('status', { length: 50 }),
  sentAt: timestamp('sent_at'),
  deliveredAt: timestamp('delivered_at'),
  readAt: timestamp('read_at'),
  errorMessage: text('error_message'),
  alertId: uuid('alert_id'),
  eventType: varchar('event_type', { length: 100 }),
  createdAt: timestamp('created_at').defaultNow().notNull()
});

export const mobileSessions = pgTable('mobile_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  mobileDeviceId: uuid('mobile_device_id').notNull().references(() => mobileDevices.id, { onDelete: 'cascade' }),
  refreshToken: text('refresh_token').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  lastUsedAt: timestamp('last_used_at'),
  ipAddress: varchar('ip_address', { length: 45 }),
  revokedAt: timestamp('revoked_at'),
  createdAt: timestamp('created_at').defaultNow().notNull()
});
