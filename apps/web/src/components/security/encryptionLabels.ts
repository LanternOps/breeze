type Translate = (key: string) => string;

const METHOD_KEYS: Record<string, string> = {
  bitlocker: "securityEncryptionPage.bitlocker",
  filevault: "securityEncryptionPage.filevault",
  luks: "securityEncryptionPage.luks",
  zfs: "securityEncryptionPage.zfs",
  none: "securityEncryptionPage.none",
  unknown: "securityEncryptionPage.unknown",
};

const STATUS_KEYS: Record<string, string> = {
  encrypted: "securityEncryptionPage.encrypted",
  partial: "securityEncryptionPage.partial",
  unencrypted: "securityEncryptionPage.unencrypted",
  unknown: "securityEncryptionPage.unknown",
  fully_encrypted: "securityEncryptionPage.fullyEncrypted",
  // BitLocker's volume states.
  fullyencrypted: "securityEncryptionPage.fullyEncrypted",
  fullydecrypted: "securityEncryptionPage.fullyDecrypted",
  encryptioninprogress: "securityEncryptionPage.encryptionInProgress",
  decryptioninprogress: "securityEncryptionPage.decryptionInProgress",
  encryptionsuspended: "securityEncryptionPage.encryptionPaused",
  decryptionsuspended: "securityEncryptionPage.decryptionPaused",
  fullyencryptedwipeinprogress: "securityEncryptionPage.wipeInProgress",
  fullyencryptedwipesuspended: "securityEncryptionPage.wipePaused",
  // What `fdesetup status` prints.
  "filevault_is_on.": "securityEncryptionPage.encrypted",
  "filevault_is_off.": "securityEncryptionPage.unencrypted",
};

function normalize(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function sentenceCase(raw: string): string {
  const spaced = raw.trim().replace(/_+/g, " ").replace(/\s+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Display label for an encryption method; proper nouns keep their casing. */
export function encryptionMethodLabel(
  method: string | null | undefined,
  t: Translate,
): string {
  if (!method) return t(/* i18n-dynamic */ METHOD_KEYS.unknown);
  const norm = normalize(method);
  const key = METHOD_KEYS[norm];
  if (key) return t(/* i18n-dynamic */ key);
  if (norm === "dm_crypt") return "dm-crypt";
  return method;
}

/** Humanized label for a device or volume encryption status enum. */
export function encryptionStatusLabel(
  status: string | null | undefined,
  t: Translate,
): string {
  if (!status) return t("security:securityDeviceList.notReported");
  const key = STATUS_KEYS[normalize(status)];
  return key ? t(/* i18n-dynamic */ key) : sentenceCase(status);
}
