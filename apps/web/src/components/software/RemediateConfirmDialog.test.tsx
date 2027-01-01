import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));

import RemediateConfirmDialog, {
  TYPED_CONFIRM_THRESHOLD,
} from "./RemediateConfirmDialog";
import { fetchWithAuth } from "../../stores/auth";

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 400): Response =>
  ({
    ok,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
    headers: new Headers({ "content-type": "application/json" }),
  }) as unknown as Response;

const POLICY = { id: "pol-1", name: "Standard apps", mode: "allowlist" as const };
const id = (n: number) => `dev-${n}`;

function preview(deviceCount: number, overrides: Record<string, unknown> = {}) {
  const deviceIds = Array.from({ length: deviceCount }, (_, i) => id(i + 1));
  return {
    policy: POLICY,
    deviceIds,
    deviceCount,
    uninstallCount: deviceCount * 2,
    software: deviceCount ? [{ name: "Zoom", deviceCount }] : [],
    softwareDistinctCount: deviceCount ? 1 : 0,
    sampleDevices: deviceIds.slice(0, 10).map((d) => ({
      deviceId: d,
      hostname: `host-${d}`,
      uninstalls: [{ name: "Zoom", version: "5.1" }],
    })),
    totalTargetDevices: deviceCount,
    capped: false,
    maxDevices: 500,
    ...overrides,
  };
}

function renderDialog(onClose = vi.fn(), onQueued = vi.fn()) {
  render(
    <RemediateConfirmDialog
      open
      policy={POLICY}
      onClose={onClose}
      onQueued={onQueued}
    />,
  );
  return { onClose, onQueued };
}

const confirmButton = () => screen.getByTestId("confirm-software-remediate");
const remediateCalls = () =>
  fetchMock.mock.calls.filter(
    ([url, init]) =>
      url === `/software-policies/${POLICY.id}/remediate` &&
      (init as RequestInit | undefined)?.method === "POST",
  );

describe("RemediateConfirmDialog (#3616)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads the server preview and states the blast radius before anything is queued", async () => {
    fetchMock.mockResolvedValueOnce(json(preview(3)));
    renderDialog();

    const body = await screen.findByTestId("software-remediate-preview");
    expect(fetchMock).toHaveBeenCalledWith(
      `/software-policies/${POLICY.id}/remediate/preview`,
    );
    expect(body.textContent).toContain("3");
    expect(body.textContent).toContain("Standard apps");
    expect(body.textContent).toContain("Zoom");
    expect(body.textContent).toContain("host-dev-1");
    expect(remediateCalls()).toHaveLength(0);
  });

  it("confirms with exactly the previewed device ids, never an empty body", async () => {
    fetchMock.mockResolvedValueOnce(json(preview(2)));
    const { onQueued, onClose } = renderDialog();
    await screen.findByTestId("software-remediate-preview");

    fetchMock.mockResolvedValueOnce(json({ queued: 2, deviceIds: [id(1), id(2)] }));
    fireEvent.click(confirmButton());

    await waitFor(() => expect(remediateCalls()).toHaveLength(1));
    const init = remediateCalls()[0]![1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ deviceIds: [id(1), id(2)] });
    await waitFor(() => expect(onQueued).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
  });

  it(`requires typing the device count at or above ${TYPED_CONFIRM_THRESHOLD} devices`, async () => {
    const count = TYPED_CONFIRM_THRESHOLD;
    fetchMock.mockResolvedValueOnce(json(preview(count)));
    renderDialog();
    await screen.findByTestId("software-remediate-preview");

    fireEvent.click(confirmButton());
    expect(remediateCalls()).toHaveLength(0);

    const input = screen.getByTestId("software-remediate-count");
    fireEvent.change(input, { target: { value: String(count - 1) } });
    fireEvent.click(confirmButton());
    expect(remediateCalls()).toHaveLength(0);

    fetchMock.mockResolvedValueOnce(json({ queued: count }));
    fireEvent.change(input, { target: { value: String(count) } });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(remediateCalls()).toHaveLength(1));
  });

  it("disables confirm when the preview finds nothing to uninstall", async () => {
    fetchMock.mockResolvedValueOnce(json(preview(0)));
    renderDialog();
    await screen.findByTestId("software-remediate-empty");

    fireEvent.click(confirmButton());
    expect(remediateCalls()).toHaveLength(0);
  });

  it("disables confirm and says nothing was queued when the preview fails", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "boom" }, false, 500));
    renderDialog();
    await screen.findByTestId("software-remediate-preview-error");

    fireEvent.click(confirmButton());
    expect(remediateCalls()).toHaveLength(0);
  });

  it("warns when the qualifying set exceeds one run's cap", async () => {
    fetchMock.mockResolvedValueOnce(
      json(preview(2, { totalTargetDevices: 812, capped: true })),
    );
    renderDialog();
    const warning = await screen.findByTestId("software-remediate-capped");
    expect(warning.textContent).toContain("812");
    expect(warning.textContent).toContain("500");
  });

  it("keeps the dialog open and surfaces the error when the remediate call fails", async () => {
    fetchMock.mockResolvedValueOnce(json(preview(1)));
    const { onClose, onQueued } = renderDialog();
    await screen.findByTestId("software-remediate-preview");

    fetchMock.mockResolvedValueOnce(
      json({ error: "MFA required", code: "MFA_REQUIRED" }, false, 403),
    );
    fireEvent.click(confirmButton());

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error" }),
      ),
    );
    expect(onQueued).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("never reports a 0-device result as success", async () => {
    fetchMock.mockResolvedValueOnce(json(preview(2)));
    renderDialog();
    await screen.findByTestId("software-remediate-preview");

    fetchMock.mockResolvedValueOnce(
      json({ message: "No matching violating devices found for remediation", queued: 0 }),
    );
    fireEvent.click(confirmButton());

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "warning" }),
      ),
    );
    expect(showToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
  });

  it("reports a partial queue as queued-of-requested, not as full success", async () => {
    fetchMock.mockResolvedValueOnce(json(preview(3)));
    renderDialog();
    await screen.findByTestId("software-remediate-preview");

    fetchMock.mockResolvedValueOnce(json({ queued: 1 }));
    fireEvent.click(confirmButton());

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "warning",
          message: expect.stringContaining("1 of 3"),
        }),
      ),
    );
    expect(showToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
  });

  it("shows the server's reason when the preview is refused", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ error: "Remediation is not available for audit-only policies" }, false, 400),
    );
    renderDialog();
    await screen.findByTestId("software-remediate-preview-error");
    expect(
      screen.getByTestId("software-remediate-dialog").textContent,
    ).toContain("Remediation is not available for audit-only policies");
  });

  describe("the titles that the person saw", () => {
    const targets = [
      { deviceId: id(1), titles: [{ name: "Zoom", vendor: "Zoom Inc", version: "5.1" }, { name: "Slack", vendor: null, version: null }] },
      { deviceId: id(2), titles: [{ name: "Zoom", vendor: "Zoom Inc", version: "5.0" }] },
    ];
    const everythingNote = () => screen.queryByTestId("software-remediate-everything");

    async function confirmed(overrides: Record<string, unknown>, answer: Record<string, unknown> = { queued: 2 }) {
      fetchMock.mockResolvedValueOnce(json(preview(2, overrides)));
      renderDialog();
      await screen.findByTestId("software-remediate-preview");
      const note = everythingNote()?.textContent ?? null;
      fetchMock.mockResolvedValueOnce(json(answer));
      fireEvent.click(confirmButton());
      await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
      return {
        note,
        body: JSON.parse(String((remediateCalls()[0]![1] as RequestInit).body)),
        toast: showToast.mock.calls[0]![0] as { type: string; message: string; detail?: string },
      };
    }

    it("sends targets and deviceIds of the preview it showed", async () => {
      const { body, note } = await confirmed({ targets, targetsCapped: false });
      expect(body).toEqual({ targets, deviceIds: [id(1), id(2)] });
      expect(note).toBeNull();
    });

    it("with an old server, only deviceIds, and the dialog says what that removes", async () => {
      const { body, note } = await confirmed({});
      expect(body).toEqual({ deviceIds: [id(1), id(2)] });
      expect(note).toMatch(/removes everything that this policy finds on these devices/);
    });

    it("the same when there are more titles than one request may name", async () => {
      const { body, note } = await confirmed({ targets: [], targetsCapped: true, titleCount: 20_001 });
      expect(body).toEqual({ deviceIds: [id(1), id(2)] });
      expect(note).toMatch(/removes everything that this policy finds on these devices/);
    });

    it("an empty list that is not marked as capped is not sent as an order for nothing", async () => {
      const { body, note } = await confirmed({ targets: [], targetsCapped: false });
      expect(body).toEqual({ deviceIds: [id(1), id(2)] });
      expect(note).not.toBeNull();
    });

    it("says how many confirmed titles were gone and on how many devices nothing was left", async () => {
      const { toast } = await confirmed({ targets }, { queued: 1, droppedTitles: 2, withoutTitles: 1 });
      expect(toast.type).toBe("warning");
      expect(toast.message).toContain("1 of 2");
      expect(toast.detail).toBe(
        "2 confirmed removals were left out, because the policy no longer finds exactly that software on the device. 1 device was left out, because nothing of what was confirmed is found there now.",
      );
    });

    it("a title that was gone does not turn a complete order into a warning", async () => {
      const { toast } = await confirmed({ targets }, { queued: 2, droppedTitles: 1, withoutTitles: 0 });
      expect(toast.type).toBe("success");
      expect(toast.detail).toBe("1 confirmed removal was left out, because the policy no longer finds exactly that software on the device.");
    });

    it("says it too when nothing was queued", async () => {
      const { toast } = await confirmed({ targets }, { queued: 0, droppedTitles: 3, withoutTitles: 2 });
      expect(toast.type).toBe("warning");
      expect(toast.detail).toContain("3 confirmed removals");
      expect(toast.detail).toContain("2 devices were left out");
    });

    it.each([[{ queued: 2 }], [{ queued: 2, droppedTitles: 0, withoutTitles: 0 }]])(
      "adds nothing when the answer has nothing to say: %j",
      async (answer) => {
        const { toast } = await confirmed({ targets }, answer);
        expect(toast.detail).toBeUndefined();
      },
    );
  });

  describe("titles that Breeze manages", () => {
    const guard = (version: string | null, name = "Endpoint Guard") => ({ name, vendor: "Guard Inc", version });
    const managedByBreeze = [
      { deviceId: id(1), titles: [guard("7.1"), guard("1.0", "Endpoint Guard Console")] },
      { deviceId: id(2), titles: [guard("7.2")] },
    ];
    const MANAGED = "software-remediate-managed";
    const lines = () => within(screen.getByTestId(MANAGED)).getAllByRole("listitem").map((li) => li.textContent);

    it("shows titles that Breeze manages as left out, a title in two versions as one line", async () => {
      fetchMock.mockResolvedValueOnce(json(preview(2, { managedByBreeze })));
      renderDialog();
      expect(await screen.findByTestId(MANAGED)).toHaveTextContent(
        "Breeze manages this software on these devices, so Remediate leaves it there.",
      );
      expect(lines()).toEqual(["Endpoint Guard2 devices", "Endpoint Guard Console1 device"]);
      expect(confirmButton()).toHaveAttribute("aria-disabled", "false");
    });

    it("also when there is nothing to remove", async () => {
      fetchMock.mockResolvedValueOnce(json(preview(0, { managedByBreeze })));
      renderDialog();
      await screen.findByTestId(MANAGED);
      expect(lines()).toHaveLength(2);
      expect(screen.getByTestId("software-remediate-empty")).toBeInTheDocument();
      expect(confirmButton()).toHaveAttribute("aria-disabled", "true");
    });

    it("groups names as the software list does and counts a device once, the most devices first", async () => {
      fetchMock.mockResolvedValueOnce(
        json(preview(2, {
          managedByBreeze: [
            { deviceId: id(3), titles: [guard("1.0", "Alpha Agent"), guard("7.1"), guard("7.2")] },
            { deviceId: id(4), titles: [guard(null, " endpoint guard ")] },
          ],
        })),
      );
      renderDialog();
      await screen.findByTestId(MANAGED);
      expect(lines()).toEqual(["Endpoint Guard2 devices", "Alpha Agent1 device"]);
    });

    it("skips a malformed entry and keeps the others", async () => {
      fetchMock.mockResolvedValueOnce(
        json(preview(2, {
          managedByBreeze: [
            null,
            { titles: [guard("7.1")] },
            { deviceId: id(1) },
            { deviceId: id(1), titles: [null, { version: "1" }, { name: "  " }, guard("7.1")] },
          ],
        })),
      );
      renderDialog();
      await screen.findByTestId(MANAGED);
      expect(lines()).toEqual(["Endpoint Guard1 device"]);
    });

    it.each([[undefined], [[]], ["yes"], [[null, { deviceId: "dev-1", titles: [] }]]])(
      "when the field is missing or empty (%j) shows nothing new",
      async (value) => {
        fetchMock.mockResolvedValueOnce(json(preview(2, { managedByBreeze: value })));
        renderDialog();
        await screen.findByTestId("software-remediate-preview");
        expect(screen.queryByTestId(MANAGED)).not.toBeInTheDocument();
      },
    );
  });
});
