import { useTranslation } from 'react-i18next';

/**
 * The types of a backed-up item, as they are stored in `c2c_backup_items.item_type`.
 * `GET /c2c/items` compares its `itemType` with the stored value as a whole, so every
 * type filter sends one of these and no other spelling.
 */
export const ITEM_TYPES = ['email', 'file', 'calendar_event', 'contact', 'chat_message'] as const;
export type ItemType = (typeof ITEM_TYPES)[number];

export const isItemType = (type: string): type is ItemType => (ITEM_TYPES as readonly string[]).includes(type);

/** The name of an item type. One that the page does not know is shown as the server sent it. */
export function useItemTypeLabel(): (type: string) => string {
  const { t } = useTranslation('common');
  return (type) => (isItemType(type) ? t(/* i18n-dynamic */ `longTail.c2c.C2CDashboard.itemTypes.${type}`) : type);
}
