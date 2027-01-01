## State
Done. Everything is pushed on `fix/ai-for-office-setup`.

# AI for Office: the setup can be finished with what the page says

Branch `fix/ai-for-office-setup`, from `origin/fix/shared-parts-joined-28`. No pull request is open.

| Point | Result | Where |
|---|---|---|
| 22. The last setup step cannot be done | **fixed now** | `clientAi/AddinManifestFiles.tsx` (new), `clientAi/OrgsTab.tsx`, `api/routes/clientAi/adminAddins.ts` (new), `api/config/clientAiAddins.ts` (new), documentation |
| 25. Words that say the wrong thing: the web | **fixed now** in `orgsTab.*` and `policyEditor.*`, 8 languages | `web/locales/*/ai.json` |
| 25. The description of the page ("in your clients' Excel") | **left**: `aiForOfficePage.description` is not one of this brief's keys. Lines are below. | `web/locales/*/ai.json:252` |
| 25. The four panes and the history | **left**: not part of this brief ("only the words of the web") | `core/…`, `api/routes/clientAi/sessions.ts` |

## What was decided on the way

- **The setting is new: `CLIENT_AI_ADDIN_URLS`.** `ADDIN_BASE_URL` exists, but only when an add-in is built, and with another value for each of the four. The API never read it. The new setting is `name=address` pairs: `excel=https://excel.example.com,word=https://word.example.com,powerpoint=https://powerpoint.example.com,outlook=https://outlook.example.com`.
- **No form for one folder that holds all four.** The built add-ins load `/config.json` and their scripts from the root of their host, so each needs a host of its own. An address with a path, and one address given for two programs, are refused.
- **A bad value stops the start**, as for the other checked settings. The message names the program, never the value. An empty value is fine, and a program can be left out.
- **The route** is `GET /client-ai/admin/addin-manifests`. It sits in the same group as the routes beside it, so it has their sign-in, their feature and partner gates, and `organizations:read`. Its answer comes from the setting alone.
- **Download** is a link with `download` that opens in a new tab. A browser saves a file from another address only when that server sends `Content-Disposition: attachment`. The page says what to do when the file is shown instead, and the documentation names the header.

## For the operator of our hosted service

1. Each add-in's `manifest.xml` must answer at the address the add-in is served from. The build writes it beside `dist/`, not into it, so it has to be copied there.
2. Set `CLIENT_AI_ADDIN_URLS` in the `.env` of each region to that region's four addresses: the `ADDIN_BASE_URL` values the add-ins were built with. Then restart the API.
3. Serve `manifest.xml` with `Content-Disposition: attachment`.
4. Until then the step says "The address is not set on this server" with a link to the documentation.

## Deviations

- **Files outside "Yours", changed because the new route or setting needs them.**
  - `api/routes/clientAi/admin.ts`: two lines that mount the route.
  - `api/system/connections/registry.ts`, `api/services/mcpCoverage.ts` and `api/__tests__/integrationOrgTargetHoldingOrg.contract.test.ts`: one line each. Contract tests ask for them.
  - `web/locales/humanizedKeyBaseline.json`: two entries out. Its test asks for that once the two texts changed.
- **Older wrong translations in the same keys were put right** after the review. Examples: the DLP choice "Log only" read "only sign in" in Spanish and Turkish, and the French button for the policy editor read "political editor-in-chief".
- **The branding text was wrong:** it said the pane shows "Governed by your IT provider". The pane shows "Powered by" and the name. The internal note ("white-label hook") is out.
- **The setup window scrolls now** on a small screen (`max-h-[90vh] overflow-y-auto`).
- **`apps/docs/…/ai-for-office.mdx`:** the first step of the technicians' "Setting it up" links to the new part as well.

## Checks

| Check | Result |
|---|---|
| Web: every test that reads the source from disk, and all of `clientAi/` | 225 of 225 files passed, 5107 tests and 1 todo (the web has 3547 test files) |
| API: `config`, `system`, `routes/clientAi`, and the contract tests in `__tests__` | 183 files ran and 181 passed. The other 2 wanted the new route file in their lists; after that both passed when run again. (The API has 6562 test files outside `integration/`.) |
| API integration: every file there that uses the client AI admin routes | 7 of 7 files, 87 tests (of 2414 integration files) |
| `npx astro check` in `apps/web` | 7022 files, 0 errors, 0 warnings |
| API type check (`tsc --build apps/api/tsconfig.tests.json`) | passed, with a Node heap of 9 GB; it ran out of memory with 8 GB |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| Documentation (`astro build` in `apps/docs`) | 220 pages built |
| The documented build commands, for Excel | run as written; `dist/` and `manifest.xml` came out with the example address |

Not run: the other web and API tests, the Go tests, E2E, and any browser. The API tests ran without the `ANTHROPIC_BASE_URL` that this machine sets: with it, `validate.test.ts` fails in hundreds of places, also without this change.

One reviewer subagent read the difference once. It had 12 findings, and all were put right.

## What was seen red

- `validate.test.ts`: the API started with an `http` address and with an unknown program.
- `adminAddins.test.ts`: 404 in place of 200 and 403, before the route was there.
- `clientAiAddins.test.ts`: a folder, and one address for two programs, were accepted.
- `AiForOfficeWords.test.ts` (new): 24 of 24, in all 8 languages: "workbook", Excel alone, and the internal note.
- `OrgsTab.test.tsx`: the last step had no files, and later the window did not scroll.
- `AddinManifestFiles.test.tsx` was red only because the component did not exist yet.

## To look at in a browser

Data: a partner with AI for Office on, `CLIENT_AI_ENTRA_CLIENT_ID` set, one organization that is mapped and switched on.

1. All four addresses set. AI for Office → Organizations → **Manage** on that organization. The last step shows four rows; Copy puts the address of its row on the clipboard; Download opens or saves the file and the window stays open.
2. The same at a width of 375 px and with a low window: the rows stack, long addresses break, and **Done** can be reached by scrolling.
3. `CLIENT_AI_ADDIN_URLS=excel=https://excel.example.com`: Excel has its address, the other three say that it is not set, and there is one link to the documentation.
4. The setting empty: one notice in place of the rows, with the link.
5. As somebody with `organizations:read` only: **Manage** leads to the same rows.
6. With the keyboard alone and with a screen reader: "Copy Excel", "Download Excel" and so on are read out. After a failed load, **Try again** keeps the focus.
7. The policy editor and the setup in German and Turkish (long texts) at 375 px.
8. In a real Microsoft 365 admin center: the names "Upload custom apps", "Provide link to manifest file" and "Upload manifest file" are still the ones on the screen. They were written from knowledge and not seen. The translated names of these buttons need the same look.

## Decisions for the owner

1. **Should a bad address stop the start of the API?** Recommended: yes, as it is now. A wrong address would otherwise be handed to customers' administrators. The price is that a typing error in an optional setting keeps the API down.
2. **Should the release build and host the four add-ins with their manifests?** Recommended: yes, later. Today a self-hoster builds them from the source.

## Lines for files of others

**`apps/web/src/locales/*/ai.json`, key `aiForOfficePage.description`:**

| Language | Text |
|---|---|
| en | Governed AI assistant in your clients' Excel, Word, PowerPoint and Outlook — provisioning, policy, audit, usage and templates |
| de-DE | Kontrollierter KI-Assistent in Excel, Word, PowerPoint und Outlook Ihrer Kunden – Bereitstellung, Richtlinien, Audit, Nutzung und Vorlagen |
| es-419 | Asistente AI gobernado en Excel, Word, PowerPoint y Outlook de sus clientes: aprovisionamiento, políticas, auditoría, uso y plantillas |
| fr-FR, fr-CA | Assistant IA gouverné dans Excel, Word, PowerPoint et Outlook de vos clients — provisionnement, politiques, audit, utilisation et modèles |
| it-IT | Assistente AI governato in Excel, Word, PowerPoint e Outlook per i tuoi clienti — provisioning, criteri, audit, utilizzo e template |
| pt-BR | Assistente de IA governado no Excel, Word, PowerPoint e Outlook dos seus clientes — provisionamento, política, auditoria, uso e modelos |
| tr-TR | Müşterilerinizin Excel, Word, PowerPoint ve Outlook uygulamalarında yönetilen yapay zeka asistanı — sağlama, politika, denetim, kullanım ve şablonlar |

`clientAi/AiForOfficeWords.test.ts` can then read `aiForOfficePage` too: add it beside `orgsTab` and `policyEditor`.

**`apps/api/src/data/docsIndex.json`** is built from the documentation and was not built again here, because every branch that changes the documentation would collide in it. After joining: `npx tsx scripts/build-docs-index.ts` from the root.

**`apps/{excel,word,powerpoint,outlook}-addin/vite.config.ts`:** a production build also asks for the development certificate and tries to install it. The documentation sets `ADDIN_NO_HTTPS=1`. Better is `defineConfig(async ({ command }) => …` with `if (command === 'serve' && !process.env.ADDIN_NO_HTTPS)`.

**`apps/{excel,word,powerpoint,outlook}-addin/README.md`**, at the end of "Runtime config":

> Put the generated `manifest.xml` at the root of the add-in's address, and name that address in the API's `CLIENT_AI_ADDIN_URLS`, so that the setup in the console can show it.

## Release note

**AI for Office: the setup shows the files to deploy.** The last step now lists the add-in file of Excel, Word, PowerPoint and Outlook with its address, Copy and Download, and says where it goes in the Microsoft 365 admin center. Self-hosters set the addresses with the new optional setting `CLIENT_AI_ADDIN_URLS`. Until it is set, the step says so and links to the documentation. Add the setting to your compose file if you keep your own copy. The setup and the policy page now speak of documents and emails where they mean all four programs.

## Pull request text

**Title:** feat(ai-for-office): the setup shows the four add-in files to deploy

**Body:**

Refs #14905

The last step of the AI for Office setup told administrators to "provide the manifest URL from your Breeze instance", but no page named one, and it spoke only of Excel.

- **Setup:** the last step lists Excel, Word, PowerPoint and Outlook, each with the address of its manifest, Copy and Download. It says where the file goes in the Microsoft 365 admin center. The window now scrolls on a small screen.
- **Setting:** `CLIENT_AI_ADDIN_URLS` (optional) holds the address each add-in is served from. It is `https` only, one host for each program, and checked at the start. Without it the step says "The address is not set on this server" and links to the documentation.
- **API:** `GET /client-ai/admin/addin-manifests` answers behind the same sign-in, feature, partner and `organizations:read` checks as the other reads of the setup.
- **Words:** the setup and the policy no longer say "Excel" or "workbook" where all four programs are meant, and carry no internal notes. This covers all 8 languages. Several older wrong translations in the same keys are corrected.
- **Documentation:** a new part, "Give the add-ins to the people", for administrators and for operators who host the add-ins themselves.

**Setting (rule 9):** home: the API's environment, because it describes the server's own deployment. Level: server. Resolver: `config/clientAiAddins.ts`. Places where it is configured: 0 before, 1 after.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhNyPiYFfgpxDhkN7n
