import SiteRecordPage from '../sites/record/SiteRecordPage';

/**
 * The site page, now a Record (#14515): this wrapper keeps the Astro page's
 * import stable while the record lives in `components/sites/record/`.
 */
export default function SiteDetailPage({ siteId }: { siteId: string }) {
  return <SiteRecordPage siteId={siteId} />;
}
