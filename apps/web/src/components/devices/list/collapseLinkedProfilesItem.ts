/**
 * "Collapse linked inactive profiles" (#14464, #2138) as an on/off item for a
 * page's menu, next to the list's other display options. It reads and writes
 * the same stored preference as the earlier list's toolbar toggle
 * (`lib/appearance.ts`), so both lists agree, and every open list that draws
 * multi-boot groups re-arranges at once (`useLinkGroupLayout` subscribes).
 * Offer it only beside a list mounted with `multibootGroups`.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  readLinkedProfileCollapsePreference,
  subscribeLinkedProfileCollapse,
  writeLinkedProfileCollapsePreference,
} from '../../../lib/appearance';
import type { ActionMenuItem } from '../../shared/ActionMenu';

export function useCollapseLinkedProfilesItem(testId: string): ActionMenuItem {
  const { t } = useTranslation('devices');
  const [collapse, setCollapse] = useState(() => readLinkedProfileCollapsePreference());
  useEffect(() => subscribeLinkedProfileCollapse(setCollapse), []);
  return {
    id: 'collapse-linked-profiles',
    label: t('devicesPage.listOptions.collapseLinked'),
    checked: collapse === 'on',
    onSelect: () => writeLinkedProfileCollapsePreference(collapse === 'on' ? 'off' : 'on'),
    testId,
  };
}
