// Public surface of rlm-report — rendering only. Takes a finished result; never queries.
export { renderReportHtml, buildReportHtml, DEFAULT_BRANDING, videoDataUri, groupAnchor } from "./render";
export type { UiReportResult, ReportBranding, ReportStep, ReportPrices, CheckRow } from "./render";
// One file per bulk run, holding every quote's own full report behind an index.
export { renderBulkReportHtml } from "./bulk-report";
export type { BulkSection } from "./bulk-report";
export * from "./regression";
