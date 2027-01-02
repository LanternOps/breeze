import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Navigation and copy names: each name refers to one thing. Locale key ids are
// unchanged; these pin the values in all 8 locales.
const LOCALES = ["en","de-DE","es-419","fr-CA","fr-FR","it-IT","pt-BR","tr-TR"] as const;
type Locale = (typeof LOCALES)[number];

const NAMES: Array<{ ns: string; path: string; values: Record<Locale, string> }> = [
  { ns: "pages", path: "titles.securityVulnerabilities", values: {"en":"Threats","de-DE":"Bedrohungen","es-419":"Amenazas","fr-CA":"Menaces","fr-FR":"Menaces","it-IT":"Minacce","pt-BR":"Ameaças","tr-TR":"Tehditler"} },
  { ns: "security", path: "securityVulnerabilitiesPage.vulnerabilities", values: {"en":"Threats","de-DE":"Bedrohungen","es-419":"Amenazas","fr-CA":"Menaces","fr-FR":"Menaces","it-IT":"Minacce","pt-BR":"Ameaças","tr-TR":"Tehditler"} },
  { ns: "common", path: "nav.aiRisk", values: {"en":"AI governance","de-DE":"KI-Governance","es-419":"Gobernanza de IA","fr-CA":"Gouvernance de l'IA","fr-FR":"Gouvernance de l'IA","it-IT":"Governance dell'IA","pt-BR":"Governança de IA","tr-TR":"Yapay Zeka Yönetişimi"} },
  { ns: "pages", path: "titles.aiRisk", values: {"en":"AI governance","de-DE":"KI-Governance","es-419":"Gobernanza de IA","fr-CA":"Gouvernance de l'IA","fr-FR":"Gouvernance de l'IA","it-IT":"Governance dell'IA","pt-BR":"Governança de IA","tr-TR":"Yapay Zeka Yönetişimi"} },
  { ns: "security", path: "aiRiskAiRiskDashboard.aiRiskEngine", values: {"en":"AI governance","de-DE":"KI-Governance","es-419":"Gobernanza de IA","fr-CA":"Gouvernance de l'IA","fr-FR":"Gouvernance de l'IA","it-IT":"Governance dell'IA","pt-BR":"Governança de IA","tr-TR":"Yapay Zeka Yönetişimi"} },
  { ns: "common", path: "nav.incidents", values: {"en":"Security Response","de-DE":"Sicherheitsreaktion","es-419":"Respuesta de seguridad","fr-CA":"Réponse de sécurité","fr-FR":"Réponse de sécurité","it-IT":"Risposta di sicurezza","pt-BR":"Resposta de segurança","tr-TR":"Güvenlik Müdahalesi"} },
  { ns: "common", path: "longTail.incidents.IncidentsPage.title", values: {"en":"Security Response","de-DE":"Sicherheitsreaktion","es-419":"Respuesta de seguridad","fr-CA":"Réponse de sécurité","fr-FR":"Réponse de sécurité","it-IT":"Risposta di sicurezza","pt-BR":"Resposta de segurança","tr-TR":"Güvenlik Müdahalesi"} },
  { ns: "pages", path: "titles.incidents", values: {"en":"Security Response","de-DE":"Sicherheitsreaktion","es-419":"Respuesta de seguridad","fr-CA":"Réponse de sécurité","fr-FR":"Réponse de sécurité","it-IT":"Risposta di sicurezza","pt-BR":"Resposta de segurança","tr-TR":"Güvenlik Müdahalesi"} },
  { ns: "tickets", path: "ticketType.change", values: {"en":"Change request","de-DE":"Änderungsanfrage","es-419":"Solicitud de cambio","fr-CA":"Demande de changement","fr-FR":"Demande de changement","it-IT":"Richiesta di modifica","pt-BR":"Solicitação de mudança","tr-TR":"Değişiklik Talebi"} },
  { ns: "discovery", path: "discoveryPage.tabs.changes", values: {"en":"Network changes","de-DE":"Netzwerkänderungen","es-419":"Cambios de red","fr-CA":"Changements réseau","fr-FR":"Changements réseau","it-IT":"Modifiche di rete","pt-BR":"Alterações de rede","tr-TR":"Ağ değişiklikleri"} },
  { ns: "common", path: "nav.approvals", values: {"en":"Action approvals","de-DE":"Aktionsfreigaben","es-419":"Aprobaciones de acciones","fr-CA":"Approbations d'actions","fr-FR":"Approbations d'actions","it-IT":"Approvazioni di azioni","pt-BR":"Aprovações de ações","tr-TR":"Eylem Onayları"} },
  { ns: "pages", path: "titles.approvals", values: {"en":"Action approvals","de-DE":"Aktionsfreigaben","es-419":"Aprobaciones de acciones","fr-CA":"Approbations d'actions","fr-FR":"Approbations d'actions","it-IT":"Approvazioni di azioni","pt-BR":"Aprovações de ações","tr-TR":"Eylem Onayları"} },
  { ns: "approvals", path: "title", values: {"en":"Action approvals","de-DE":"Aktionsfreigaben","es-419":"Aprobaciones de acciones","fr-CA":"Approbations d'actions","fr-FR":"Approbations d'actions","it-IT":"Approvazioni di azioni","pt-BR":"Aprovações de ações","tr-TR":"Eylem Onayları"} },
  { ns: "approvals", path: "description", values: {"en":"Review AI actions and other high-impact requests waiting for your decision.","de-DE":"Prüfen Sie KI-Aktionen und andere folgenreiche Anfragen, die auf Ihre Entscheidung warten.","es-419":"Revisa las acciones de IA y otras solicitudes de alto impacto que esperan tu decisión.","fr-CA":"Examinez les actions d'IA et les autres demandes à fort impact qui attendent votre décision.","fr-FR":"Examinez les actions d'IA et les autres demandes à fort impact qui attendent votre décision.","it-IT":"Esamina le azioni dell'IA e le altre richieste ad alto impatto in attesa della tua decisione.","pt-BR":"Analise as ações de IA e outras solicitações de alto impacto que aguardam sua decisão.","tr-TR":"Kararınızı bekleyen yapay zeka işlemlerini ve diğer yüksek etkili talepleri inceleyin."} },
  { ns: "devices", path: "deviceInfoTab.helperVersion", values: {"en":"Assist version","de-DE":"Assist-Version","es-419":"Versión de Assist","fr-CA":"Version d'Assist","fr-FR":"Version d'Assist","it-IT":"Versione di Assist","pt-BR":"Versão do Assist","tr-TR":"Assist sürümü"} },
  { ns: "devices", path: "filterAddDropdown.fields.helperVersion", values: {"en":"Assist version","de-DE":"Assist-Version","es-419":"Versión de Assist","fr-CA":"Version d'Assist","fr-FR":"Version d'Assist","it-IT":"Versione di Assist","pt-BR":"Versão do Assist","tr-TR":"Assist sürümü"} },
  { ns: "policies", path: "configurationPolicies.featureTabs.helperTab.lifecycleMode", values: {"en":"Assist lifecycle on RD Session Hosts","de-DE":"Assist-Lebenszyklus auf RD-Sitzungshosts","es-419":"Ciclo de vida de Assist en hosts de sesión de RD","fr-CA":"Cycle de vie d'Assist sur les hôtes de session RD","fr-FR":"Cycle de vie d'Assist sur les hôtes de session RD","it-IT":"Ciclo di vita di Assist sugli host sessione RD","pt-BR":"Ciclo de vida do Assist em hosts de sessão RD","tr-TR":"Assist yaşam döngüsü"} },
  { ns: "policies", path: "configurationPolicies.featureTabs.helperTab.brandingTitle", values: {"en":"Assist branding","de-DE":"Assist-Branding","es-419":"Marca de Assist","fr-CA":"Image de marque d'Assist","fr-FR":"Personnalisation d'Assist","it-IT":"Personalizzazione di Assist","pt-BR":"Marca do Assist","tr-TR":"Assist markalaması"} },
  { ns: "policies", path: "configurationPolicies.featureTabs.helperTab.brandingHelp", values: {"en":"Text and colors shown in Assist. Leave a field blank to inherit. Logos, links and custom styles are not supported.","de-DE":"Texte und Farben, die in Assist angezeigt werden. Leere Felder werden geerbt. Logos, Links und eigene Stile werden nicht unterstützt.","es-419":"Textos y colores que se muestran en Assist. Deja un campo vacío para heredar. No se admiten logotipos, enlaces ni estilos personalizados.","fr-CA":"Textes et couleurs affichés dans Assist. Laissez un champ vide pour hériter. Les logos, liens et styles personnalisés ne sont pas pris en charge.","fr-FR":"Textes et couleurs affichés dans Assist. Laissez un champ vide pour hériter. Les logos, liens et styles personnalisés ne sont pas pris en charge.","it-IT":"Testi e colori mostrati in Assist. Lascia un campo vuoto per ereditare. Loghi, link e stili personalizzati non sono supportati.","pt-BR":"Textos e cores exibidos no Assist. Deixe um campo em branco para herdar. Logotipos, links e estilos personalizados não são compatíveis.","tr-TR":"Assist'te gösterilen metinler ve renkler. Devralmak için alanı boş bırakın. Logolar, bağlantılar ve özel stiller desteklenmez."} },
  { ns: "policies", path: "configurationPolicies.featureTabs.helperTab.brandingErrorContrast", values: {"en":"This color is hard to read on the Assist background. Choose a darker or lighter color.","de-DE":"Diese Farbe ist auf dem Assist-Hintergrund schwer lesbar. Wählen Sie eine dunklere oder hellere Farbe.","es-419":"Este color es difícil de leer sobre el fondo de Assist. Elige un color más oscuro o más claro.","fr-CA":"Cette couleur est difficile à lire sur l'arrière-plan d'Assist. Choisissez une couleur plus foncée ou plus claire.","fr-FR":"Cette couleur est difficile à lire sur l'arrière-plan d'Assist. Choisissez une couleur plus foncée ou plus claire.","it-IT":"Questo colore è difficile da leggere sullo sfondo di Assist. Scegli un colore più scuro o più chiaro.","pt-BR":"Esta cor é difícil de ler no fundo do Assist. Escolha uma cor mais escura ou mais clara.","tr-TR":"Bu renk Assist arka planında zor okunuyor. Daha koyu veya daha açık bir renk seçin."} },
  { ns: "settings", path: "aiModels.surfaces.helper", values: {"en":"Breeze Assist","de-DE":"Breeze Assist","es-419":"Breeze Assist","fr-CA":"Breeze Assist","fr-FR":"Breeze Assist","it-IT":"Breeze Assist","pt-BR":"Breeze Assist","tr-TR":"Breeze Assist"} },
  // Short enough for the search field of the queue.
  { ns: "tickets", path: "ticketsPage.searchPlaceholder", values: {"en":"Search by number or subject","de-DE":"Nummer oder Betreff","es-419":"Buscar por número o asunto","fr-CA":"Rechercher par numéro ou sujet","fr-FR":"Rechercher par numéro ou sujet","it-IT":"Cerca per numero o oggetto","pt-BR":"Buscar por número ou assunto","tr-TR":"Numara veya konuya göre ara"} },
  // Short enough for the menu at 1024 px.
  { ns: "common", path: "nav.disasterRecovery", values: {"en":"Disaster Recovery","de-DE":"Disaster Recovery","es-419":"Recuperación ante desastres","fr-CA":"Reprise après sinistre","fr-FR":"Reprise après sinistre","it-IT":"Ripristino di emergenza","pt-BR":"Recuperação de Desastres","tr-TR":"Olağanüstü Durum Kurtarma"} },
  { ns: "pages", path: "titles.dr", values: {"en":"Disaster Recovery","de-DE":"Disaster Recovery","es-419":"Recuperación ante desastres","fr-CA":"Reprise après sinistre","fr-FR":"Reprise après sinistre","it-IT":"Ripristino di emergenza","pt-BR":"Recuperação de desastres","tr-TR":"Olağanüstü Durum Kurtarma"} },
  { ns: "backup", path: "dRDashboard.disasterRecovery", values: {"en":"Disaster Recovery","de-DE":"Disaster Recovery","es-419":"Recuperación ante desastres","fr-CA":"Reprise après sinistre","fr-FR":"Reprise après sinistre","it-IT":"Disaster recovery","pt-BR":"Recuperação de desastre","tr-TR":"Olağanüstü Durum Kurtarma"} },
];

// Longer sentences that mention the end-user app: each must now name Breeze Assist.
const CONTAINS: Array<{ ns: string; path: string; values: Record<Locale, string> }> = [
  { ns: "settings", path: "partnerAiBudgets.offWarning", values: {"en":"Breeze Assist","de-DE":"Breeze Assist","es-419":"Breeze Assist","fr-CA":"Breeze Assist","fr-FR":"Breeze Assist","it-IT":"Breeze Assist","pt-BR":"Breeze Assist","tr-TR":"Breeze Assist"} },
  { ns: "settings", path: "partnerAiBudgets.offConfirmMessage", values: {"en":"Breeze Assist","de-DE":"Breeze Assist","es-419":"Breeze Assist","fr-CA":"Breeze Assist","fr-FR":"Breeze Assist","it-IT":"Breeze Assist","pt-BR":"Breeze Assist","tr-TR":"Breeze Assist"} },
  { ns: "settings", path: "aiModels.offering.tools.profileHint.standard", values: {"en":"Breeze Assist","de-DE":"in Breeze Assist","es-419":"Breeze Assist","fr-CA":"Breeze Assist","fr-FR":"Breeze Assist","it-IT":"in Breeze Assist","pt-BR":"no Breeze Assist","tr-TR":"Breeze Assist’te"} },
];

const read = (locale: string, ns: string) =>
  JSON.parse(readFileSync(join(__dirname, locale, `${ns}.json`), 'utf8'));
const get = (obj: unknown, path: string) =>
  path.split('.').reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], obj);

describe('navigation and copy names', () => {
  for (const { ns, path, values } of NAMES) {
    it.each(LOCALES)(`%s: ${ns}:${path}`, (locale) => {
      expect(get(read(locale, ns), path)).toBe(values[locale]);
    });
  }

  for (const { ns, path, values } of CONTAINS) {
    it.each(LOCALES)(`%s: ${ns}:${path} names Breeze Assist`, (locale) => {
      expect(String(get(read(locale, ns), path))).toContain(values[locale]);
    });
  }
});
