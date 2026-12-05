#!/usr/bin/env python3
"""ADR-007 evaluation probe. Runs the same checks against one FHIR R4 server, on synthetic records only.

Usage: probe.py <base-url-of-fhir-R4-root> <token-file-or-'none'> <out.json>
Every record is synthetic: names say so, national-ID-like identifiers are in the 99xxxxxx range.
"""
import json, sys, time, urllib.request, urllib.error, statistics

BASE = sys.argv[1].rstrip('/')
TOKEN = None if sys.argv[2] == 'none' else open(sys.argv[2]).read().strip()
OUT = sys.argv[3]
results = {}

def call(method, path, body=None, headers=None, auth=True):
    url = path if path.startswith('http') else f'{BASE}/{path.lstrip("/")}'
    h = {'accept': 'application/fhir+json'}
    if body is not None:
        h['content-type'] = 'application/fhir+json'
    if auth and TOKEN:
        h['authorization'] = f'Bearer {TOKEN}'
    h.update(headers or {})
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read(); status = r.status
    except urllib.error.HTTPError as e:
        raw = e.read(); status = e.code
    ms = (time.perf_counter() - t0) * 1000
    try:
        js = json.loads(raw) if raw else None
    except Exception:
        js = {'_raw': raw[:300].decode(errors='replace')}
    return status, js, ms

def record(name, ok, detail):
    results[name] = {'ok': ok, 'detail': detail}
    print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}")

def issue_text(js):
    try:
        return '; '.join((i.get('diagnostics') or i.get('details', {}).get('text') or i.get('code', '')) for i in js.get('issue', []))[:240]
    except Exception:
        return str(js)[:240]

# 0. Without a token
s, js, _ = call('GET', 'Patient?_count=1', auth=False)
record('unauthenticated-read-refused', s in (401, 403), f'HTTP {s} without a token')

# 1. Synthetic patient
patient = {
    'resourceType': 'Patient',
    'identifier': [{'system': 'urn:civora:synthetic:national-id', 'value': '99000001'}],
    'name': [{'family': 'Synthetic', 'given': ['Test-Patient-One']}],
    'gender': 'female', 'birthDate': '1990-01-01',
    'meta': {'tag': [{'system': 'urn:civora:data', 'code': 'synthetic'}]},
}
s, p, _ = call('POST', 'Patient', patient)
record('create-patient', s == 201, f'HTTP {s}')
pid = p['id']
pref = {'reference': f'Patient/{pid}'}

# 2. Emergency-summary resources, as one transaction bundle (how a bridge would load a source's answer)
import uuid
def entry(r):
    return {'fullUrl': f'urn:uuid:{uuid.uuid4()}', 'resource': r, 'request': {'method': 'POST', 'url': r['resourceType']}}
bundle = {'resourceType': 'Bundle', 'type': 'transaction', 'entry': [
    entry({'resourceType': 'AllergyIntolerance', 'patient': pref, 'clinicalStatus': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', 'code': 'active'}]},
           'verificationStatus': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification', 'code': 'confirmed'}]},
           'code': {'coding': [{'system': 'http://snomed.info/sct', 'code': '764146007', 'display': 'Penicillin'}]}, 'criticality': 'high'}),
    entry({'resourceType': 'Condition', 'subject': pref, 'clinicalStatus': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/condition-clinical', 'code': 'active'}]},
           'code': {'coding': [{'system': 'http://snomed.info/sct', 'code': '44054006', 'display': 'Diabetes mellitus type 2'}]}}),
    entry({'resourceType': 'MedicationStatement', 'subject': pref, 'status': 'active',
           'medicationCodeableConcept': {'coding': [{'system': 'http://www.whocc.no/atc', 'code': 'A10BA02', 'display': 'metformin'}]}}),
    entry({'resourceType': 'Immunization', 'patient': pref, 'status': 'completed', 'occurrenceDateTime': '2020-01-01',
           'vaccineCode': {'coding': [{'system': 'http://hl7.org/fhir/sid/cvx', 'code': '115', 'display': 'Tdap'}]}}),
    entry({'resourceType': 'Observation', 'subject': pref, 'status': 'final',
           'code': {'coding': [{'system': 'http://loinc.org', 'code': '882-1', 'display': 'ABO and Rh group'}]},
           'valueCodeableConcept': {'text': 'O Rh+ (synthetic)'}}),
]}
t0 = time.perf_counter()
s, b, ms = call('POST', '', bundle)
ids = {}
if s == 200:
    for e in b.get('entry', []):
        loc = e.get('response', {}).get('location', '')
        rt, rid = loc.split('/')[0], loc.split('/')[1] if '/' in loc else None
        ids[rt] = rid
record('transaction-bundle', s == 200 and len(ids) == 5, f'HTTP {s}, {len(ids)} of 5 created in {ms:.0f} ms')

# 3. Validation on write: an invalid code in a required binding, and an unknown element
s, js, _ = call('POST', 'Patient', {'resourceType': 'Patient', 'gender': 'not-a-gender'})
record('rejects-invalid-code', s in (400, 422), f'HTTP {s}: {issue_text(js) if js else ""}')
s, js, _ = call('POST', 'Patient', {'resourceType': 'Patient', 'notAnElement': True})
record('rejects-unknown-element', s in (400, 422), f'HTTP {s}: {issue_text(js) if js else ""}')
s, js, _ = call('POST', 'Patient/$validate', {'resourceType': 'Patient', 'gender': 'not-a-gender'})
errs = [i for i in (js or {}).get('issue', []) if i.get('severity') in ('error', 'fatal')]
record('validate-operation-flags-bad-code', bool(errs), f'HTTP {s}, {len(errs)} error issue(s): {issue_text(js) if js else ""}')
s, js, _ = call('POST', 'Patient/$validate', {'resourceType': 'Patient', 'notAnElement': True})
errs = [i for i in (js or {}).get('issue', []) if i.get('severity') in ('error', 'fatal')]
record('validate-operation-flags-unknown-element', bool(errs) or s in (400, 422), f'HTTP {s}, {len(errs)} error issue(s): {issue_text(js) if js else ""}')

# 4. Consent (FHIR R4): the patient permits a role, for a period, for the emergency-summary classes
consent = {
    'resourceType': 'Consent', 'status': 'active',
    'scope': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/consentscope', 'code': 'patient-privacy'}]},
    'category': [{'coding': [{'system': 'http://loinc.org', 'code': '59284-0'}]}],
    'patient': pref, 'dateTime': '2026-12-05T09:00:00Z',
    'policyRule': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/v3-ActCode', 'code': 'OPTIN'}]},
    'provision': {'type': 'permit', 'period': {'start': '2026-12-05T09:00:00Z', 'end': '2027-12-05T09:00:00Z'},
                  'actor': [{'role': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', 'code': 'PRCP'}]},
                             'reference': {'reference': 'Organization/synthetic-clinic'}}],
                  'action': [{'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/consentaction', 'code': 'access'}]}],
                  'class': [{'system': 'http://hl7.org/fhir/resource-types', 'code': c} for c in ('AllergyIntolerance', 'Condition', 'MedicationStatement', 'Immunization')]},
}
s, c, _ = call('POST', 'Consent', consent)
if s in (400, 422):
    # Some servers check that a reference resolves; retry without the unresolvable organisation.
    consent['provision']['actor'][0]['reference'] = {'display': 'Synthetic clinic'}
    s, c, _ = call('POST', 'Consent', consent)
record('store-consent', s == 201, f'HTTP {s}' + ('' if s == 201 else f': {issue_text(c)}'))
s, js, _ = call('GET', f'Consent?patient=Patient/{pid}&status=active')
n = len((js or {}).get('entry', []))
record('search-consent-by-patient', s == 200 and n == 1, f'HTTP {s}, {n} found')
# Does the server enforce the stored Consent by itself? Read an Observation (not a permitted class) with the same token.
s, js, _ = call('GET', f'Observation?patient=Patient/{pid}')
record('consent-not-enforced-by-server-alone', True, f'Observation search with an admin token after a Consent that permits only 4 classes: HTTP {s}, {len((js or {}).get("entry", []))} returned (enforcement is the bridge\'s job)')

# 5. Provenance
s, pv, _ = call('POST', 'Provenance', {'resourceType': 'Provenance', 'target': [{'reference': f'AllergyIntolerance/{ids.get("AllergyIntolerance")}'}],
                                        'recorded': '2026-12-05T09:00:00Z', 'agent': [{'who': {'display': 'Simulated clinic source (synthetic)'}}]})
record('store-provenance', s == 201, f'HTTP {s}' + ('' if s == 201 else f': {issue_text(pv)}'))

# 6. AuditEvent written by a client, then changed: is the server's store tamper-evident?
ae = {'resourceType': 'AuditEvent', 'type': {'system': 'http://dicom.nema.org/resources/ontology/DCM', 'code': '110110'},
      'recorded': '2026-12-05T09:00:00Z', 'agent': [{'requestor': True, 'who': {'display': 'Synthetic clinician'}}],
      'source': {'observer': {'display': 'civora-health-bridge (evaluation)'}}, 'entity': [{'what': pref}]}
s, a, _ = call('POST', 'AuditEvent', ae)
record('store-auditevent', s == 201, f'HTTP {s}')
if s == 201:
    a['outcomeDesc'] = 'changed after the fact'
    s2, _, _ = call('PUT', f'AuditEvent/{a["id"]}', a)
    s3, _, _ = call('DELETE', f'AuditEvent/{a["id"]}')
    record('auditevent-can-be-changed', True, f'update HTTP {s2}, delete HTTP {s3} (2xx means the server store alone is not tamper-evident)')

# 7. Patient $everything and $summary (International Patient Summary)
s, js, ms = call('GET', f'Patient/{pid}/$everything')
n = len((js or {}).get('entry', []))
record('patient-everything', s == 200 and n >= 6, f'HTTP {s}, {n} entries, {ms:.0f} ms')
s, js, ms = call('GET', f'Patient/{pid}/$summary')
kinds = sorted({e['resource']['resourceType'] for e in (js or {}).get('entry', [])}) if s == 200 else []
record('patient-summary-ips', s == 200, f'HTTP {s}, {ms:.0f} ms, types {kinds}' if s == 200 else f'HTTP {s}: {issue_text(js) if js else ""}')

# 8. Versions: update then read version 1
aid = ids.get('AllergyIntolerance')
s, al, _ = call('GET', f'AllergyIntolerance/{aid}')
al['criticality'] = 'low'
s, _, _ = call('PUT', f'AllergyIntolerance/{aid}', al)
s2, h, _ = call('GET', f'AllergyIntolerance/{aid}/_history')
vids = [e['resource']['meta']['versionId'] for e in h.get('entry', [])]
first = vids[-1] if vids else '1'
s1, v1, _ = call('GET', f'AllergyIntolerance/{aid}/_history/{first}')
record('versions-and-history', s1 == 200 and v1.get('criticality') == 'high' and len(h.get('entry', [])) == 2, f'vread first version ({first[:8]}) HTTP {s1} criticality={v1.get("criticality")}, history {len(h.get("entry", []))} versions')

# 9. Latency (one machine, warm, sequential; indicative only)
reads = [call('GET', f'Patient/{pid}')[2] for _ in range(200)]
searches = [call('GET', f'AllergyIntolerance?patient=Patient/{pid}')[2] for _ in range(100)]
def pct(xs, q):
    xs = sorted(xs); return xs[min(len(xs) - 1, int(round(q * (len(xs) - 1))))]
record('latency', True, f'read p50 {statistics.median(reads):.1f} ms p95 {pct(reads, .95):.1f} ms; search p50 {statistics.median(searches):.1f} ms p95 {pct(searches, .95):.1f} ms')

# 10. Hard delete ($expunge) for a short-retention cache
oid = ids.get('Observation')
s, js, _ = call('DELETE', f'Observation/{oid}')
s1, js1, _ = call('POST', f'Observation/{oid}/$expunge', {'resourceType': 'Parameters', 'parameter': [{'name': 'expungeDeletedResources', 'valueBoolean': True}, {'name': 'expungePreviousVersions', 'valueBoolean': True}]})
s2, js2, _ = call('GET', f'Observation/{oid}/_history')
left = len((js2 or {}).get('entry', [])) if s2 == 200 else 0
record('expunge', s1 in (200, 202) and left == 0, f'delete HTTP {s}, $expunge HTTP {s1}{"" if s1 in (200, 202) else ": " + issue_text(js1)}, history after: HTTP {s2}, {left} versions left')

json.dump({'base': BASE, 'patient': pid, 'ids': ids, 'results': results}, open(OUT, 'w'), indent=2)
