#!/usr/bin/env bash
# P7-T1: FHIR conformance of the health bridge, with the official HL7 FHIR validator.
#
# Input: the samples written by services/health-bridge/src/bridge.db.test.ts with FHIR_SAMPLES_DIR set: every FHIR body
# the bridge answers in its end-to-end test (CapabilityStatement, searchset and emergency-dataset Bundles, single
# resources, OperationOutcomes), every resource it writes to the FHIR store (Consent, Provenance, AuditEvent) and the
# SIMULATED source's synthetic records and capability. One file per distinct shape.
# Checked against FHIR R4 (4.0.1): structure, cardinality, invariants and terminology bindings (the validator's default
# terminology server). Fails on any error or fatal issue; warnings are listed, not fatal.
#
# The validator is the HL7 FHIR core library (ca.uhn.hapi.fhir:org.hl7.fhir.validation 7.0.9, see pom.xml) resolved by
# Maven from Maven Central with checksums checked, driven by Validate.java through the same service calls as its command
# line. It needs a JDK 17 or later, Maven, Node and network access to Maven Central, the FHIR package registry and the
# terminology server: the CI job "fhir conformance" runs it (all three are blocked from the development sandbox).
# Usage: run.sh <samples dir> [<report dir>]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
samples="${1:?samples dir}"
report="${2:-$(dirname "$samples")/fhir-validation}"
mkdir -p "$report"
shopt -s nullglob
files=("$samples"/*.json)
[ ${#files[@]} -gt 0 ] || { echo "no samples in $samples" >&2; exit 2; }

mvn -B -q -C -f "$here/pom.xml" dependency:build-classpath -Dmdep.outputFile="$report/classpath.txt" -Dmdep.includeScope=runtime
java -version 2>&1 | head -1
# The terminology server is outside CIVORA. When its name cannot be resolved, the validator stops before it reads a file:
# that fault alone is tried again, twice. Any other failure, and any outcome written, stands as it is.
rm -f "$report/outcome.json"
for attempt in 1 2 3; do
  rc=0
  java -Xmx3g -cp "$(cat "$report/classpath.txt")" "$here/Validate.java" "$report/outcome.json" "${files[@]}" > "$report/validator.log" 2>&1 || rc=$?
  [ ! -s "$report/outcome.json" ] && [ "$attempt" -lt 3 ] && grep -q 'UnknownHostException: tx\.fhir\.org' "$report/validator.log" || break
  echo "attempt $attempt: tx.fhir.org could not be resolved, nothing was validated; trying again in $((attempt * 30)) s"
  sleep $((attempt * 30))
done
grep -m2 -E 'Terminology server|Loading FHIR' "$report/validator.log" || true
if [ ! -s "$report/outcome.json" ]; then
  echo "the validator wrote no outcome (exit $rc); last lines of its log:" >&2
  tail -40 "$report/validator.log" >&2
  exit 1
fi
node "$here/summarise.mjs" "$report/outcome.json" "${files[@]}"
