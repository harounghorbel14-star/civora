// P7-T1: reads the validator's -output (one OperationOutcome per input file) and fails on any error or fatal issue.
// Usage: node summarise.mjs <outcome.json> <input files...>
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const [outcomePath, ...inputs] = process.argv.slice(2);
const doc = JSON.parse(readFileSync(outcomePath, 'utf8'));
const FILE_EXT = 'http://hl7.org/fhir/StructureDefinition/operationoutcome-file';
const outcomes = doc.resourceType === 'Bundle' ? (doc.entry ?? []).map((e) => e.resource) : [doc];
const fileOf = (oo) => (oo.extension ?? []).find((x) => x.url === FILE_EXT)?.valueString ?? '(single input)';

const counts = { fatal: 0, error: 0, warning: 0, information: 0 };
const errors = [];
const warnings = new Map();
for (const oo of outcomes) {
  for (const i of oo.issue ?? []) {
    counts[i.severity] = (counts[i.severity] ?? 0) + 1;
    const where = (i.expression ?? i.location ?? [])[0] ?? '';
    const what = i.details?.text ?? i.diagnostics ?? i.code;
    if (i.severity === 'error' || i.severity === 'fatal') errors.push(`${basename(fileOf(oo))}  ${where}  ${what}`);
    else if (i.severity === 'warning') warnings.set(what, (warnings.get(what) ?? 0) + 1);
  }
}

console.log(`FHIR R4 validation (HL7 validator): ${inputs.length} files, ${outcomes.length} outcomes; ` +
  `fatal ${counts.fatal}, error ${counts.error}, warning ${counts.warning}, information ${counts.information}`);
if (warnings.size) {
  console.log('\nWarnings (distinct messages, with counts):');
  for (const [w, n] of [...warnings].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(3)}  ${w}`);
}
if (errors.length) {
  console.log('\nErrors:');
  for (const e of errors) console.log(`  ${e}`);
}
const missing = outcomes.length !== inputs.length;
if (missing) console.log(`\nFAIL: ${inputs.length} files given, ${outcomes.length} outcomes returned`);
process.exit(errors.length || missing ? 1 : 0);
