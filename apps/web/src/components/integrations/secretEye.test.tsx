import "@/lib/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The eye at the secrets of the connection cards. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
vi.mock("@/lib/authScope", async (importOriginal) => {
  const claims = { scope: "partner", orgId: null, partnerId: "p-1" };
  return {
    ...(await importOriginal<typeof import("@/lib/authScope")>()),
    useJwtClaims: () => ({ status: "resolved", claims }),
    getJwtClaims: () => claims,
  };
});
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

import { useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import BackupProvidersIntegration from "./BackupProvidersIntegration";
import GoogleWorkspaceIntegration from "./GoogleWorkspaceIntegration";
import HuntressIntegration from "./HuntressIntegration";
import M365Integration from "./M365Integration";
import Pax8Integration from "./Pax8Integration";
import SecurityIntegration from "./SecurityIntegration";
import StripePaymentsIntegration from "./StripePaymentsIntegration";
import { answerFrom, json, typedServer } from "./typedFixture";

let server: ReturnType<typeof typedServer>;

beforeEach(() => {
  useAuthStore.setState({ user: { id: "u-1", canManagePartnerWide: true, permissions: [{ resource: "*", action: "*" }] } as never });
  useOrgStore.setState({ currentOrgId: "org-a", allOrgs: false, organizations: [{ id: "org-a", name: "Acme" }, { id: "org-b", name: "Borealis" }] as never });
  server = typedServer();
  answerFrom(fetchWithAuth, () => server);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null });
  vi.restoreAllMocks();
});

const find = (name: string): HTMLInputElement | HTMLTextAreaElement =>
  (screen.queryByTestId(name) ?? screen.getByLabelText(name, { exact: false, selector: "input, textarea, select" })) as HTMLInputElement;
/** The fields of the Google card have no label of their own. */
const google = (index: number) => () => document.querySelectorAll<HTMLInputElement>("fieldset input, fieldset textarea")[index]!;
const type = (field: string | (() => HTMLInputElement), value: string) =>
  fireEvent.change(typeof field === "string" ? find(field) : field(), { target: { value } });
const press = (name: string | RegExp) =>
  fireEvent.click((typeof name === "string" ? screen.queryByTestId(name) : null) ?? screen.getByRole("button", { name }));
/** Lets every answer that is on its way arrive. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

describe("the eye: what is typed after the page emptied the field is hidden", () => {
  const EYES = [
    { card: "SentinelOne", Card: SecurityIntegration, fields: ["s1-api-token"], show: /^Show/, save: "s1-save" },
    { card: "Huntress", Card: HuntressIntegration, fields: ["Deployment account key", "API key", "API secret", "Webhook secret"], show: /^Show/, save: "Update" },
    { card: "Pax8", Card: Pax8Integration, fields: ["pax8-client-secret"], show: /^Show/, save: "pax8-save" },
    { card: "Microsoft 365", Card: M365Integration, fields: ["Client secret"], show: /^Show/, save: "Update connection" },
  ];
  const showAll = (show: RegExp) => { for (const eye of screen.getAllByRole("button", { name: show })) fireEvent.click(eye); };

  it.each(EYES)("$card, after a save", async ({ Card, fields, show, save }) => {
    render(<Card />);
    await settle();
    for (const field of fields) type(field, "typed-secret");
    showAll(show);
    for (const field of fields) expect(find(field)).toHaveAttribute("type", "text");
    press(save);
    await settle();
    for (const field of fields) {
      expect(find(field)).toHaveValue("");
      expect(find(field)).toHaveAttribute("type", "password");
    }
  });

  it.each(EYES)("$card: a save that failed leaves the field as it is", async ({ Card, fields, show, save }) => {
    for (const key of Object.keys(server)) if (key.startsWith("POST ")) server[key] = () => json({ error: "No" }, 400);
    render(<Card />);
    await settle();
    for (const field of fields) type(field, "typed-secret");
    showAll(show);
    press(save);
    await settle();
    for (const field of fields) expect(find(field)).toHaveAttribute("type", "text");
  });

  it.each([
    { ...EYES[0]!, disconnect: "s1-disconnect", confirm: "s1-disconnect-confirm" },
    { ...EYES[1]!, disconnect: "huntress-disconnect", confirm: "huntress-disconnect-confirm" },
    { ...EYES[3]!, disconnect: /^Disconnect/, confirm: /^Disconnect/ },
  ])("$card, after a disconnect", async ({ Card, fields, show, disconnect, confirm }) => {
    render(<Card />);
    await settle();
    showAll(show);
    press(disconnect);
    await settle();
    const dialog = screen.getByRole("dialog");
    fireEvent.click(typeof confirm === "string" ? screen.getByTestId(confirm) : [...dialog.querySelectorAll("button")].find((b) => confirm.test(b.textContent ?? ""))!);
    await settle();
    for (const field of fields) expect(find(field)).toHaveAttribute("type", "password");
  });

  it("Google Workspace, after a save", async () => {
    render(<GoogleWorkspaceIntegration />);
    await settle();
    type(google(2), "typed-secret");
    press("Show key");
    press("Update connection");
    await settle();
    expect(google(2)()).toHaveValue("");
    expect(screen.getByRole("button", { name: "Show key" })).toBeInTheDocument();
  });

  it("Backup: after a new connection, another provider, a cancelled and a saved re-entry", async () => {
    render(<BackupProvidersIntegration />);
    await settle();
    press("backup-providers-add");
    press("backup-add-password-toggle");
    type("backup-add-provider", "dropsuite");
    type("backup-add-provider", "cove");
    expect(find("backup-add-password")).toHaveAttribute("type", "password");
    press("backup-add-password-toggle");
    for (const [field, value] of [["name", "Second"], ["partner-name", "Example MSP"], ["username", "svc"], ["password", "x"]]) type(`backup-add-${field}`, value!);
    press("backup-add-submit");
    await settle();
    press("backup-providers-add");
    expect(find("backup-add-password")).toHaveAttribute("type", "password");

    press("backup-connection-rotate");
    press("backup-connection-password-toggle");
    press("backup-connection-rotate-cancel");
    press("backup-connection-rotate");
    expect(find("backup-connection-password")).toHaveAttribute("type", "password");
    press("backup-connection-password-toggle");
    for (const field of ["partner-name", "username", "password"]) type(`backup-connection-${field}`, "x");
    press("backup-connection-save");
    await settle();
    press("backup-connection-rotate");
    expect(find("backup-connection-password")).toHaveAttribute("type", "password");
  });
});

describe("the browser puts no saved password into a secret", () => {
  it.each([
    { card: "SentinelOne", Card: SecurityIntegration, secrets: 1 },
    { card: "Huntress", Card: HuntressIntegration, secrets: 4 },
    { card: "Pax8", Card: Pax8Integration, secrets: 2 },
    { card: "Microsoft 365", Card: M365Integration, secrets: 1 },
    { card: "Stripe", Card: StripePaymentsIntegration, secrets: 1 },
  ])("$card", async ({ Card, secrets }) => {
    render(<Card />);
    await settle();
    const fields = [...document.querySelectorAll('input[type="password"]')];
    expect(fields).toHaveLength(secrets);
    for (const field of fields) expect(field).toHaveAttribute("autocomplete", "new-password");
  });
});
