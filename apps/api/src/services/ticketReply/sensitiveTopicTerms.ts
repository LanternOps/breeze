/**
 * Term lists for the "always a human" reply screen (AI-run helpdesk loop W06, #4176).
 * Data only; see sensitiveTopicScreen.ts for how they are matched.
 *
 * Every term is stored in normalised spelling (lowercase, diacritics stripped,
 * straight apostrophe), so it is a fixed point of `normalizeForScreen`; a unit
 * test asserts this. A leading `=` marks a term that must match whole, with no
 * letter or digit touching either side. Every other term is a substring match.
 *
 * Adding a term needs only a test; removing one needs a reviewer.
 */

export type SensitiveTermLang = 'en' | 'de' | 'es' | 'fr' | 'it' | 'pt' | 'tr';

export type SensitiveTermCategory =
  | 'credentials'
  | 'mfa'
  | 'account_access'
  | 'mail_forwarding'
  | 'payment'
  | 'purchase'
  | 'legal'
  | 'complaint'
  | 'security_settings';

export const SENSITIVE_TOPIC_TERMS: Record<SensitiveTermCategory, Record<SensitiveTermLang, readonly string[]>> = {
  credentials: {
    en: ['password', 'passcode', 'passphrase', '=pin', 'login details', 'log-in details', 'credentials'],
    de: ['passwort', 'kennwort', 'zugangsdaten', 'anmeldedaten'],
    es: ['contrasena', 'clave de acceso', 'credenciales', 'datos de acceso'],
    fr: ['mot de passe', 'identifiants', "code d'acces"],
    it: ["parola d'ordine", 'credenziali', 'codice di accesso'],
    pt: ['senha', 'credenciais', 'dados de acesso'],
    tr: ['sifre', 'parola', 'kimlik bilgileri', 'giris bilgileri'],
  },
  mfa: {
    en: [
      '=mfa',
      '=2fa',
      'two-factor',
      'two factor',
      'multi-factor',
      'multifactor',
      'authenticator',
      'verification code',
      'one-time code',
      'one time code',
      '=otp',
      'security key',
      'sms code',
    ],
    de: ['zwei-faktor', 'zweifaktor', 'bestatigungscode', 'einmalcode', 'sicherheitsschlussel'],
    es: ['dos factores', 'doble factor', 'codigo de verificacion', 'autenticador'],
    fr: ['double authentification', 'deux facteurs', 'code de verification', 'authentificateur'],
    it: ['due fattori', 'doppio fattore', 'codice di verifica', 'autenticatore'],
    pt: ['dois fatores', 'codigo de verificacao', 'autenticador'],
    tr: ['iki faktor', 'dogrulama kodu', 'tek kullanimlik'],
  },
  account_access: {
    en: [
      'account access',
      'access to my account',
      'locked out',
      'account locked',
      'unlock my account',
      'account disabled',
      'reactivate my account',
      'mailbox access',
      'shared mailbox',
      'delegate',
      'admin rights',
      'administrator rights',
      'admin access',
      'grant access',
      'give access',
      'remove access',
      'revoke access',
      'permission to',
    ],
    de: ['konto gesperrt', 'zugriff auf postfach', 'adminrechte', 'administratorrechte', 'berechtigung'],
    es: ['cuenta bloqueada', 'acceso a mi cuenta', 'buzon', 'permisos', 'derechos de administrador'],
    fr: [
      'compte bloque',
      'compte verrouille',
      'acces a mon compte',
      'boite aux lettres',
      'droits administrateur',
      'autorisation',
    ],
    it: [
      'account bloccato',
      'accesso al mio account',
      'casella condivisa',
      'cassetta postale',
      'diritti di amministratore',
      'permessi',
    ],
    pt: [
      'conta bloqueada',
      'acesso a minha conta',
      'caixa de correio',
      'caixa compartilhada',
      'permissoes',
      'direitos de administrador',
    ],
    tr: ['hesap kilit', 'hesabim kilit', 'hesabima erisim', 'posta kutusu', 'yonetici yetki'],
  },
  mail_forwarding: {
    en: [
      'forward my email',
      'forward emails',
      'forwarding',
      'auto-forward',
      'redirect my email',
      'inbox rule',
      'mail rule',
    ],
    de: ['weiterleitung', 'weiterleiten', 'umleitung', 'posteingangsregel'],
    es: ['reenviar', 'reenvio', 'redirigir', 'regla de bandeja'],
    fr: ['transfert des mails', 'transferer mes mails', 'redirection', 'regle de boite'],
    it: ['inoltro', 'inoltrare', 'reindirizzare', 'regola posta'],
    pt: ['encaminhar', 'encaminhamento', 'redirecionar', 'regra de caixa'],
    tr: ['yonlendir', 'iletme kurali'],
  },
  payment: {
    en: [
      'bank',
      '=iban',
      '=swift',
      'routing number',
      'account number',
      'sort code',
      '=bsb',
      'wire transfer',
      'credit card',
      'card number',
      'payment details',
      'invoice',
      'billing',
    ],
    de: ['bankverbindung', 'kontonummer', 'uberweisung', 'kreditkarte', 'zahlung', 'rechnung'],
    es: [
      'banco',
      'cuenta bancaria',
      'numero de cuenta',
      'transferencia',
      'tarjeta de credito',
      'pago',
      'factura',
    ],
    fr: [
      'banque',
      '=rib',
      'numero de compte',
      'virement',
      'carte de credit',
      'carte bancaire',
      'paiement',
      'facture',
    ],
    it: ['banca', 'conto corrente', 'bonifico', 'carta di credito', 'pagamento', 'fattura'],
    pt: ['conta bancaria', 'cartao de credito', 'pagamento', 'fatura', 'boleto', '=pix'],
    tr: ['banka', 'hesap numarasi', 'havale', '=eft', 'kredi karti', 'odeme', 'fatura'],
  },
  purchase: {
    en: ['=buy', 'purchase', '=order', '=quote', 'pricing', '=price', 'licence', 'license', 'subscription', 'renew'],
    de: ['kaufen', 'bestell', 'angebot', 'lizenz', 'abonnement', 'preis'],
    es: ['comprar', 'compra', 'pedido', 'presupuesto', 'cotizacion', 'licencia', 'suscripcion', 'precio'],
    fr: ['acheter', 'achat', 'commande', 'devis', 'licence', 'abonnement', '=prix'],
    it: ['acquist', 'ordine', 'preventivo', 'licenza', 'abbonamento', 'prezzo'],
    pt: ['comprar', 'compra', 'pedido', 'orcamento', 'cotacao', 'licenca', 'assinatura', 'preco'],
    tr: ['satin al', 'siparis', 'teklif', 'lisans', 'abonelik', 'fiyat'],
  },
  legal: {
    en: ['lawyer', 'attorney', 'solicitor', 'legal', 'lawsuit', '=sue', '=court', 'subpoena', '=gdpr', 'data protection', '=police', 'contract'],
    de: ['anwalt', 'klage', 'gericht', 'rechtlich', '=dsgvo', 'datenschutz', 'polizei', 'vertrag'],
    es: ['abogado', 'demanda', 'tribunal', 'legal', '=rgpd', 'proteccion de datos', 'policia', 'contrato'],
    fr: ['avocat', 'plainte', 'tribunal', 'juridique', '=rgpd', 'protection des donnees', '=police', 'contrat'],
    it: ['avvocato', 'causa legale', 'tribunale', 'legale', '=gdpr', 'protezione dei dati', 'polizia', 'contratto'],
    pt: ['advogado', 'processo judicial', 'tribunal', 'juridico', '=lgpd', 'protecao de dados', 'policia', 'contrato'],
    tr: ['avukat', '=dava', 'mahkeme', 'hukuki', '=kvkk', 'kisisel veri', '=polis', 'sozlesme'],
  },
  complaint: {
    en: [
      'complaint',
      'complain',
      'unacceptable',
      'disappointed',
      'frustrated',
      'angry',
      'escalate',
      'speak to a manager',
      'your manager',
      'cancel our contract',
      'cancel the contract',
      'refund',
      'compensation',
    ],
    de: ['beschwerde', 'beschweren', 'inakzeptabel', 'enttauscht', 'verargert', 'eskalieren', 'vorgesetzt', 'kundigung', 'kundigen', 'erstattung'],
    es: ['queja', 'quejarme', 'reclamacion', 'reclamo', 'inaceptable', 'decepcionado', 'molesto', 'gerente', 'cancelar el contrato', 'reembolso'],
    fr: ['reclamation', 'inacceptable', 'decu', 'mecontent', 'resilier', 'remboursement'],
    it: ['reclamo', 'lamentela', 'inaccettabile', 'deluso', 'arrabbiato', 'disdire', 'rimborso'],
    pt: ['reclamacao', 'reclamar', 'inaceitavel', 'decepcionado', 'irritado', 'gerente', 'cancelar o contrato', 'reembolso'],
    tr: ['sikayet', 'kabul edilemez', 'hayal kirikligi', 'iptal', '=iade'],
  },
  security_settings: {
    en: [
      'antivirus',
      'anti-virus',
      'firewall',
      'disable security',
      'turn off security',
      'exclusion',
      'whitelist',
      'allowlist',
      '=vpn',
      'bitlocker',
      'recovery key',
      'encryption key',
    ],
    de: ['virenschutz', 'sicherheitseinstellung', 'ausnahme', 'wiederherstellungsschlussel'],
    es: ['cortafuegos', 'desactivar la seguridad', 'exclusion', 'lista blanca', 'clave de recuperacion'],
    fr: ['pare-feu', 'desactiver la securite', 'liste blanche', 'cle de recuperation'],
    it: ['disattivare la sicurezza', 'esclusione', 'lista bianca', 'chiave di ripristino'],
    pt: ['desativar a seguranca', 'exclusao', 'lista branca', 'chave de recuperacao'],
    tr: ['guvenlik duvari', 'guvenligi kapat', 'istisna', 'beyaz liste', 'kurtarma anahtari'],
  },
};
