import "@/lib/i18n";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import SiteMappingCard from "./SiteMappingCard";
import { mapKey, type ControllerSite, type UnifiHostOption } from "./unifiTypes";

const groups = [{ id: "o1", name: "Acme", isInternal: false, sites: [{ id: "site-1", name: "Main office", orgId: "o1" }] }];
const common = { sitesByOrg: groups, onRefresh: vi.fn(), onRetryMappings: vi.fn(), mappingsState: "ready" as const };

function Cloud({ hosts, onSave, hostsComplete }: { hosts: UnifiHostOption[]; hostsComplete?: boolean; onSave: (selection: Record<string, string>) => void }) {
  const [selection, setSelection] = useState<Record<string, string>>({});
  return (
    <SiteMappingCard {...common} variant="cloud" hosts={hosts} hostsComplete={hostsComplete} hostsLoading={false} hostsError={null}
      selection={selection} setSelection={setSelection} savingMappings={false} onSave={() => onSave(selection)} />
  );
}

const cells = (testId: string, column: number) =>
  screen.getAllByTestId(testId).map((row) => row.querySelectorAll("td")[column]!.textContent);

describe("SiteMappingCard sorting and pages", () => {
  it("sorts the sites of all hosts by host and by site", () => {
    render(<Cloud onSave={vi.fn()} hosts={[
      { id: "h2", name: "Bravo", sites: [{ id: "s1", name: "West" }, { id: "s2", name: "East" }] },
      { id: "h1", name: "Alpha", sites: [{ id: "s1", name: "North" }] },
    ]} />);
    fireEvent.click(screen.getByRole("button", { name: "Sort by UniFi host" }));
    expect(cells("unifi-mapping-row", 1)).toEqual(["North", "West", "East"]);
    fireEvent.click(screen.getByRole("button", { name: "Sort by UniFi site" }));
    expect(cells("unifi-mapping-row", 1)).toEqual(["East", "North", "West"]);
  });

  it("offers no order while a key could not be read, and says that sites may be missing", () => {
    const hosts = [{ id: "h2", name: "Bravo", sites: [{ id: "s1", name: "West" }] }, { id: "h1", name: "Alpha", sites: [{ id: "s2", name: "North" }] }];
    const { rerender } = render(<Cloud onSave={vi.fn()} hosts={hosts} hostsComplete={false} />);
    expect(screen.getByTestId("unifi-hosts-incomplete-banner")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Sort by/ })).toBeNull();
    expect(cells("unifi-mapping-row", 1)).toEqual(["West", "North"]);
    rerender(<Cloud onSave={vi.fn()} hosts={hosts} hostsComplete />);
    expect(screen.getAllByRole("button", { name: /^Sort by/ })).toHaveLength(2);
  });

  it("keeps what was chosen on another page and saves it", () => {
    const onSave = vi.fn();
    render(<Cloud onSave={onSave} hosts={[{ id: "h", name: "Host", sites: Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, name: `Site ${i}` })) }]} />);
    expect(screen.getAllByTestId("unifi-mapping-row")).toHaveLength(50);
    fireEvent.change(screen.getAllByTestId("unifi-mapping-select")[0]!, { target: { value: "site-1" } });
    fireEvent.click(screen.getByTestId("unifi-site-mapping-pager-next"));
    expect(screen.getAllByTestId("unifi-mapping-row")).toHaveLength(10);
    fireEvent.click(screen.getByTestId("unifi-mapping-save"));
    expect(onSave).toHaveBeenCalledWith({ [mapKey("h", "s0")]: "site-1" });
  });

  it("sorts and pages the sites of self-hosted controllers", () => {
    const controllerSites = Array.from({ length: 60 }, (_, i) => ({
      collectorId: "col", localSiteId: `s${i}`, name: `Site ${i}`, mapped: false,
    })) as unknown as ControllerSite[];
    render(<SiteMappingCard {...common} variant="self_hosted" controllerSites={controllerSites} selection={{}} setSelection={vi.fn()}
      savingControllerMappings={false} onSave={vi.fn()} />);
    expect(screen.getAllByTestId("unifi-controller-mapping-row")).toHaveLength(50);
    const header = screen.getByRole("button", { name: "Sort by Controller site" });
    fireEvent.click(header);
    fireEvent.click(header);
    expect(cells("unifi-controller-mapping-row", 0)[0]).toContain("Site 59");
    fireEvent.click(screen.getByTestId("unifi-site-mapping-pager-next"));
    expect(screen.getAllByTestId("unifi-controller-mapping-row")).toHaveLength(10);
  });
});
