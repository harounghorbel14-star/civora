import { Counter } from '@prometheus-io/client';

/**
 * Documents refused because a service behind them failed (Phase 11, finding S11-21; docs/phase-11/09). The label is one
 * of two fixed words: no case, person, institution or file. Both start at 0, so that the first failure is an increase.
 */
const failures = new Counter<'dependency'>({
  name: 'civora_core_document_failures_total',
  help: 'Documents not stored, not read or not scanned because the object store or the malware scanner failed or did not answer',
  labelNames: ['dependency'],
});
export type DocumentDependency = 'object-store' | 'malware-scanner';
for (const dependency of ['object-store', 'malware-scanner'] as const) failures.inc({ dependency }, 0);

export const documentMetrics = {
  failed(dependency: DocumentDependency): void { failures.inc({ dependency }); },
};
