// One layout for every record (docs/superpowers/specs/web-ui/2026-12-19-shared-filter-bar-record-layout-states-spec.md, section 3).
export { RecordPage } from './RecordPage';
export { RecordHeader, type RecordHeaderProps } from './RecordHeader';
export { recordAction, type RecordActionOverrides } from './recordAction';
export { RecordState, type RecordStateProps } from './RecordState';
export { RecordTabs, type RecordTabsProps } from './RecordTabs';
export { RecordFacts, type RecordFact, type RecordFactsProps } from './RecordFacts';
export { useRecordSource } from './useRecordSource';
export { permittedTabs, recordTabInHash, useActiveRecordTab, useRecordHash } from './recordTabHash';
export type * from './types';
