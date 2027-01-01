# Breeze translation terminology

Use this glossary when translating UI copy. Translate the meaning in the product
context, not the isolated English word. Brand names, protocol names, acronyms,
template variables (`{{name}}`), and code values remain unchanged.

| English concept | pt-BR | es-419 | fr-FR | fr-CA | de-DE | it-IT |
|---|---|---|---|---|---|---|
| network switch | switch | conmutador | commutateur | commutateur | Netzwerk-Switch | switch |
| virtual switch (Hyper-V) | switch virtual | conmutador virtual | commutateur virtuel | commutateur virtuel | virtueller Switch | switch virtuale |
| UI selector/switcher | seletor | selector | sélecteur | sélecteur | Umschalter/Auswahl | selettore |
| switch/change (verb) | alternar/mudar | cambiar | changer/passer | changer/passer | wechseln | cambiare/passare |
| endpoint (managed device) | endpoint | endpoint | terminal | terminal | Endpoint | endpoint |
| Microsoft Entra tenant | locatário do Entra | inquilino de Entra | tenant Entra | locataire Entra | Entra-Mandant | tenant Entra |
| ticket | chamado | ticket | ticket | billet | Ticket | ticket |
| patch (software update) | patch/correção | parche | correctif | correctif | Patch | patch |
| site (managed location) | local | sitio | site | site | Standort | sito |
| agent (Breeze software) | agente | agente | agent | agent | Agent | agente |
| scope (access/filter boundary) | escopo | alcance | périmètre | portée | Bereich | ambito |
| policy | política | política | politique | politique | Richtlinie | criterio |
| agreement template (legal doc attached to a quote) | modelo de acordo | plantilla de acuerdo | modèle de convention | modèle d'entente | Vereinbarungsvorlage | modello di accordo |
| signed agreement (frozen, customer-signed instance) | acordo assinado | acuerdo firmado | convention signée | entente signée | unterzeichnete Vereinbarung | accordo firmato |
| smoke test | teste de verificação | prueba de verificación | test de vérification | test de vérification | Smoke-Test | smoke test |
| recipe (an AI Operator workflow in the Recipe Library) | receita | receta | recette | recette | Rezept | ricetta |
| checklist item (ticket checklist) | item do checklist | elemento de la lista de verificación | élément de la liste de contrôle | élément de la liste de vérification | Checklisten-Punkt | voce della checklist |
| onboarding (bringing a new person's accounts online) | admissão | alta | intégration | intégration | Onboarding | inserimento |
| temporary password | senha temporária | contraseña temporal | mot de passe temporaire | mot de passe temporaire | temporäres Passwort | password temporanea |
| organizational unit (Google Workspace OU) | unidade organizacional | unidad organizativa | unité d'organisation | unité organisationnelle | Organisationseinheit | unità organizzativa |
| licence seat | assento de licença | puesto de licencia | siège de licence | siège de licence | Lizenzplatz | posto licenza |
| Threats (the malware and threat detections page) | Ameaças | Amenazas | Menaces | Menaces | Bedrohungen | Minacce |
| AI governance (page for tool tiers, guardrails, approval history) | Governança de IA | Gobernanza de IA | Gouvernance de l'IA | Gouvernance de l'IA | KI-Governance | Governance dell'IA |
| Security Response (the incident workflow) | Resposta de segurança | Respuesta de seguridad | Réponse de sécurité | Réponse de sécurité | Sicherheitsreaktion | Risposta di sicurezza |
| Change Requests (Service Desk ticket type) | Solicitações de mudança | Solicitudes de cambio | Demandes de changement | Demandes de changement | Änderungsanfragen | Richieste di modifica |
| Network changes (Discovery tab) | Alterações de rede | Cambios de red | Changements réseau | Changements réseau | Netzwerkänderungen | Modifiche di rete |
| Action approvals (AI actions and other high-impact requests) | Aprovações de ações | Aprobaciones de acciones | Approbations d'actions | Approbations d'actions | Aktionsfreigaben | Approvazioni di azioni |
| Knowledge connector (file and email index extension) | Conector de conhecimento | Conector de conocimiento | Connecteur de connaissances | Connecteur de connaissances | Wissensconnector | Connettore di conoscenza |
| Pending (ticket status) | Pendente | Pendiente | En attente | En attente | Ausstehend | In attesa |
| On hold (ticket status) | Em espera | En espera | Suspendu | Suspendu | In der Warteschleife | In sospeso |
| Breeze Assist (the end-user app; brand name, never translated) | Breeze Assist | Breeze Assist | Breeze Assist | Breeze Assist | Breeze Assist | Breeze Assist |

## Context rules

- `Switch` under device roles, discovered asset types, SNMP templates, or Hyper-V
  is networking equipment. Never translate it as an action or electrical switch.
- `switcher` in navigation is a selector, not networking equipment.
- `tenant` means an identity/cloud tenancy. Do not use words meaning renter,
  incoming, or resident unless that term is established Microsoft terminology in
  the locale.
- `grant` in OAuth means authorization or permission, never a financial grant.
- `apply` for settings means apply a change, never apply for a job.
- Preserve the catalog's established formality: `você`, `usted`, `vous`, `Sie`,
  and the existing Italian second-person voice.
- Billing, legal, privacy, and contractual language still requires native-speaker
  review before being treated as legally authoritative.
- `Agreement template` and `signed agreement` are the legal document library and its
  customer-signed instances. They are NOT the recurring billing `contract`, which keeps
  its own word in every locale (contrato / contrat / Vertrag / contratto / sözleşme).
  Never translate both concepts with the same noun — telling them apart is the whole
  point of the vocabulary split. tr-TR is not in the table above: use
  `anlaşma şablonu` and `imzalı anlaşma`, keeping `sözleşme` for the billing contract.
- `Invoice note` is the contract's free-text `terms` field, which is printed as the
  Notes block on generated invoices. Translate it as a note on an invoice, never as
  legal terms.
- A contract's `Internal notes` (the `notes` field) are staff-only and never printed on
  an invoice or shown to the customer (#9347). Translate "internal" as internal to the
  MSP, never as "private to the customer".
- `Recipe` (an AI Operator workflow in the Recipe Library) and `checklist item` (an item on a
  ticket checklist) are listed in the table above. tr-TR is not in the table: use `tarif` for
  recipe and `kontrol listesi öğesi` for checklist item.
- `Onboarding` (bringing a new person's accounts online), `temporary password`, `organizational unit` (Google Workspace OU) and `licence seat` are listed in the table above. tr-TR is not in the table: use `işe giriş işlemleri` for onboarding, `geçici şifre` for temporary password, `kuruluş birimi` for organizational unit (Google's own term) and `lisans hakkı` for licence seat. Never translate onboarding with a word meaning hiring or recruiting.
- `Threats`, `AI governance`, `Security Response`, `Change Requests`, `Network changes`, `Action approvals` and `Knowledge connector` are listed in the table above. tr-TR is not in the table: use `Tehditler`, `Yapay Zeka Yönetişimi`, `Güvenlik Müdahalesi`, `Değişiklik Talepleri`, `Ağ değişiklikleri`, `Eylem Onayları`. For the ticket statuses `Pending` and `On hold` use `Beklemede` and `Askıda`; never translate both with the same word. `Breeze Assist` is a product name and stays unchanged in every locale. `Security Response` is not the Service Desk `Incident` ticket type; never translate both with the same noun.
