import { useEffect, useState, type ReactNode } from "react";
import { usePermissions } from "@/lib/permissions";
import { DeviceGroupLink } from "../configurationPolicies/TargetLink";
import { useReadEntity } from "../configurationPolicies/featureTabs/entityReads";
import { OrgName, useOrgName } from "../scripts/ScriptScope";
import { EntityLink } from "../shared/EntityLink";

/** What a policy is assigned to, as the effective configuration sends it: a level and an id, no name. */
export type PolicySource = { level: string; targetId: string };

type KnownSource = { name: string; orgId?: string | null };
/** The sites and groups that could be read, by `level:id`. */
export type KnownSources = Readonly<Record<string, KnownSource>>;

const keyOf = ({ level, targetId }: PolicySource) => `${level}:${targetId}`;

/**
 * Reads the names of the sites and device groups among `sources`, each once.
 * One that cannot be read is left out, and its level stands alone.
 */
export function useSourceNames(sources: PolicySource[]): KnownSources {
  const readEntity = useReadEntity();
  const { can } = usePermissions();
  const readsSites = can("sites", "read");
  const [known, setKnown] = useState<KnownSources>({});
  const wanted = [...new Set(
    sources.filter(({ level }) => level === "device_group" || (level === "site" && readsSites)).map(keyOf),
  )].sort().join("|");

  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    for (const key of wanted.split("|")) {
      const [level, id] = key.split(":") as [string, string];
      const url = level === "site" ? `/orgs/sites/${encodeURIComponent(id)}` : `/device-groups/${encodeURIComponent(id)}`;
      void readEntity(url)
        .then(({ ok, body }) => {
          const item = ok ? (body?.data ?? body) : null;
          if (cancelled || typeof item?.name !== "string") return;
          setKnown((prev) => ({ ...prev, [key]: { name: item.name, orgId: item.orgId } }));
        })
        .catch((err) => console.error("[useSourceNames] the source of a policy could not be read:", err));
    }
    return () => {
      cancelled = true;
    };
  }, [wanted, readEntity]);

  return known;
}

function OrganizationSource({ id, wrap }: { id: string; wrap: (name: ReactNode) => ReactNode }) {
  const name = useOrgName(id);
  return name ? <>{wrap(<OrgName orgId={id} name={name} />)}</> : null;
}

/**
 * The name of the organization, site or group a policy is assigned to, with a
 * link to exactly it, inside `wrap`. Nothing where the level says it all (all
 * organizations, this device) or the name is not known.
 */
export function SourceName({ source, known, wrap = (name) => name }: {
  source: PolicySource;
  known: KnownSources;
  wrap?: (name: ReactNode) => ReactNode;
}) {
  if (source.level === "organization") return <OrganizationSource id={source.targetId} wrap={wrap} />;
  const item = known[keyOf(source)];
  if (!item) return null;
  return (
    <>
      {wrap(source.level === "site"
        ? <EntityLink kind="site" id={source.targetId} name={item.name} />
        : <DeviceGroupLink id={source.targetId} name={item.name} orgId={item.orgId} />)}
    </>
  );
}

/** The group a restriction comes through. Its name came with the restriction; whose group it is, only the read says. */
export function RestrictingGroup({ source, name, known }: { source: PolicySource; name: string | null; known: KnownSources }) {
  const item = known[keyOf(source)];
  const shown = name ?? item?.name;
  if (!shown || source.level !== "device_group") return <>{shown ?? source.targetId}</>;
  return <DeviceGroupLink id={source.targetId} name={shown} orgId={item?.orgId} />;
}
