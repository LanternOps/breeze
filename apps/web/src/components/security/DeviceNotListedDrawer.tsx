import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
import { Drawer } from "../shared/Drawer";
import { entityHref } from "../shared/EntityLink";

/** A link to the details of a device that the list in the same link does not show. */
export default function DeviceNotListedDrawer({ deviceId, title, onClose }: { deviceId: string; title: string; onClose(): void }) {
  const { t } = useTranslation("security");
  return (
    <Drawer open onClose={onClose} title={title} dataTestId="security-details-not-listed">
      <div className="flex-1 overflow-y-auto px-5 py-4">
        <p className="text-sm text-muted-foreground">{t("securityDeviceList.detailsNotListed")}</p>
        <a href={entityHref("device", deviceId)} onClick={(event) => claimSamePageHashClick(event)} className="mt-3 inline-block text-sm text-primary hover:underline">
          {t("securityDeviceList.openDevice")}
        </a>
      </div>
    </Drawer>
  );
}
