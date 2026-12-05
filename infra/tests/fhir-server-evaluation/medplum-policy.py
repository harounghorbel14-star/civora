#!/usr/bin/env python3
"""ADR-007 evaluation: can a Medplum access policy limit a client to one patient's emergency summary, read only?

Usage: medplum-policy.py <medplum-base-url> <work-dir>
The work dir holds mp-token and mp-project (from run.sh) and medplum-result.json (from probe.py). Synthetic records only.
"""
import json, sys, urllib.request, urllib.error, urllib.parse
B, S = sys.argv[1].rstrip('/'), sys.argv[2]
T = open(f'{S}/mp-token').read().strip(); PRJ = open(f'{S}/mp-project').read().strip()
res = json.load(open(f'{S}/medplum-result.json')); A = res['patient']
def call(m, path, body=None, tok=None, ctype='application/fhir+json', form=None):
    h = {'accept': 'application/json'}
    if tok: h['authorization'] = f'Bearer {tok}'
    data = None
    if form is not None: data = urllib.parse.urlencode(form).encode(); h['content-type'] = 'application/x-www-form-urlencoded'
    elif body is not None: data = json.dumps(body).encode(); h['content-type'] = ctype
    r = urllib.request.Request(B + path, data=data, method=m, headers=h)
    try:
        with urllib.request.urlopen(r) as x: return x.status, json.loads(x.read() or b'null')
    except urllib.error.HTTPError as e:
        raw = e.read(); return e.code, (json.loads(raw) if raw else None)
F = '/fhir/R4'
s, pb = call('POST', F + '/Patient', {'resourceType': 'Patient', 'name': [{'family': 'Synthetic', 'given': ['Test-Patient-Two']}], 'identifier': [{'system': 'urn:civora:synthetic:national-id', 'value': '99000002'}]}, T)
B_id = pb['id']
s, ab = call('POST', F + '/AllergyIntolerance', {'resourceType': 'AllergyIntolerance', 'patient': {'reference': f'Patient/{B_id}'}, 'clinicalStatus': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', 'code': 'active'}]}, 'code': {'text': 'Peanut (synthetic)'}}, T)
classes = ['AllergyIntolerance', 'Condition', 'MedicationStatement', 'Immunization']
policy = {'resourceType': 'AccessPolicy', 'name': 'eval: emergency summary of one synthetic patient, read only',
          'resource': [{'resourceType': 'Patient', 'readonly': True, 'criteria': f'Patient?_id={A}'}] +
                      [{'resourceType': c, 'readonly': True, 'criteria': f'{c}?patient=Patient/{A}'} for c in classes]}
s, ap = call('POST', F + '/AccessPolicy', policy, T); print('access policy', s)
s, cl = call('POST', f'/admin/projects/{PRJ}/client', {'name': 'eval-emergency-grant', 'accessPolicy': {'reference': f'AccessPolicy/{ap["id"]}'}}, T, ctype='application/json'); print('client', s)
s, tk = call('POST', '/oauth2/token', form={'grant_type': 'client_credentials', 'client_id': cl['id'], 'client_secret': cl['secret']}); print('token', s, 'expires_in', tk.get('expires_in'), 'scope', tk.get('scope'))
G = tk['access_token']
ids = res['ids']
checks = [
  ('read own patient', 'GET', f'/Patient/{A}', None, 200),
  ('read own allergy', 'GET', f'/AllergyIntolerance/{ids["AllergyIntolerance"]}', None, 200),
  ('search own conditions', 'GET', f'/Condition?patient=Patient/{A}', None, 200),
  ('read other patient', 'GET', f'/Patient/{B_id}', None, 404),
  ('read other patient\'s allergy', 'GET', f'/AllergyIntolerance/{ab["id"]}', None, 404),
  ('search all allergies (only own come back)', 'GET', '/AllergyIntolerance', None, 200),
  ('read a class outside the grant (Observation)', 'GET', f'/Observation?patient=Patient/{A}', None, 403),
  ('read Consent (outside the grant)', 'GET', f'/Consent?patient=Patient/{A}', None, 403),
  ('write an allergy (grant is read only)', 'POST', '/AllergyIntolerance', {'resourceType': 'AllergyIntolerance', 'patient': {'reference': f'Patient/{A}'}, 'clinicalStatus': {'coding': [{'system': 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', 'code': 'active'}]}, 'code': {'text': 'x'}}, 403),
]
out = []
for name, m, p, body, want in checks:
    s, js = call(m, F + p, body, G)
    extra = ''
    if js and js.get('resourceType') == 'Bundle':
        pats = {(e['resource'].get('patient') or e['resource'].get('subject') or {}).get('reference') for e in js.get('entry', [])}
        extra = f", {len(js.get('entry', []))} entries, patients {sorted(p for p in pats if p)}"
        ok = s == want and pats <= {f'Patient/{A}'}
    else:
        ok = s == want or (want in (403, 404) and s in (403, 404))
    print(('PASS' if ok else 'FAIL'), name, f'HTTP {s} (expected {want}){extra}')
    out.append({'check': name, 'http': s, 'expected': want, 'ok': ok})
json.dump(out, open(f'{S}/medplum-policy-result.json', 'w'), indent=2)
sys.exit(0 if all(o['ok'] for o in out) else 1)
