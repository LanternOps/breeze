/**
 * The quiet period counts from the slot an occurrence key names
 * (services/automationQuietPeriod.ts), so the parser and the functions that
 * build the keys must agree. This ties them together.
 */
import { describe, expect, it } from 'vitest';
// The worker's own slot key, not a copy of its format.
import { formatScheduleTriggerKey } from '../services/automationRuntime';
import {
  configPolicyEventOccurrence,
  configPolicyOccurrenceSlotInstant,
  configPolicyScheduleOccurrence,
  configPolicySlotOccurrence,
  legacyConfigPolicyEventOccurrence,
  legacyConfigPolicyScheduleOccurrence,
} from './configPolicyAutomationJobShapes';

const ITEM = '1b6c2d7e-8f90-4a1b-8c2d-3e4f5a6b7c8d';
const TRIGGER = 'c0ffee00-1111-4222-8333-444455556666';
const AUTOMATION = '7a1f0b5e-4c9d-4a3e-9b52-0c6f1d2e3a41';
const DEVICE = '0d1e2f30-4152-4637-a849-5a6b7c8d9e0f';

describe('configPolicyOccurrenceSlotInstant', () => {
  it.each([
    '2027-01-09T03:00:00.000Z',
    '2027-12-31T23:59:00.000Z',
    '2028-02-29T00:00:00.000Z',
  ])('reads the slot %s back from every schedule key the builders make', (iso) => {
    const slotKey = formatScheduleTriggerKey(new Date(iso));
    const keys = [
      configPolicyScheduleOccurrence(ITEM, TRIGGER, slotKey),
      legacyConfigPolicyScheduleOccurrence(AUTOMATION, slotKey),
      configPolicySlotOccurrence({ id: AUTOMATION, itemKey: ITEM }, TRIGGER, slotKey),
      configPolicySlotOccurrence({ id: AUTOMATION, itemKey: ITEM }, undefined, slotKey),
    ];
    for (const key of keys) expect(configPolicyOccurrenceSlotInstant(key)?.toISOString()).toBe(iso);
  });

  it('an event key names no slot, whatever its event id looks like', () => {
    for (const eventId of ['e7e7e7e7-0000-4000-8000-000000000001', 'schedule:202701090300', 'x:schedule:202701090300']) {
      expect(configPolicyOccurrenceSlotInstant(configPolicyEventOccurrence(ITEM, TRIGGER, DEVICE, eventId))).toBeNull();
      expect(configPolicyOccurrenceSlotInstant(legacyConfigPolicyEventOccurrence(AUTOMATION, DEVICE, eventId))).toBeNull();
    }
  });

  it('a key that is not one of ours, or a slot that is not a time, names no slot', () => {
    for (const key of ['', 'schedule:202701090300', `${ITEM}:schedule:2027010903`, `${ITEM}:schedule:202713010300`,
      `${ITEM}:schedule:202702300300`, `${ITEM}:schedule:202701092460`, `${ITEM}:schedule:202701090300:not-run`]) {
      expect(configPolicyOccurrenceSlotInstant(key), key).toBeNull();
    }
  });
});
