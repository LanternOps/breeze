# Second look before 1.0: settings, integrations, people, AI, administration
## State
Working: /settings/users, /settings/roles, /settings/profile, /settings/connected-apps, /account/*, /login, /register, /reset-password, /setup, /oauth/consent, /admin/connected-apps, /admin/users/[id]/devices, /admin/third-party-catalog, /admin/trust-queue, /admin/trust/act, /admin/account-deletion-requests, /admin/monitor-conversion, /admin/sending-domains, /admin/patch-advisories, /admin/quarantined, /admin/system, /admin/preview-features

Start commit: edf514ef. First version. These first findings have been read once and are still to be refuted by a second reader; the order, the page table and the packages follow in the last version.

1. Password checklist (register, reset, setup, invitation) ticks rules that the server does not have and misses one it has. `components/auth/PasswordStrength.tsx:13`, `apps/api/src/services/password.ts:53`.
2. Users: "Session idle timeout is configured under Security" leads an organization-level user to the Organizations list. `components/settings/UsersPage.tsx:59`, `pages/settings/organization.astro`.
3. Roles: with all organizations selected, a role made for one organization is announced and then not in the list.
4. Consent page sends people to the wrong Connected apps page.
5. Quarantined devices: no menu or palette entry for those who may release a device.
6. Account deletion requests: the mail leads partner administrators to a page that refuses them.
7. Sending domains, trust queue: a missing second factor replaces the whole page with "Sign in as a platform admin".
8. Trust action from the mail does not say what a suspension does; the queue does.
9. The search on /settings does not know the words that Cmd+K knows.
