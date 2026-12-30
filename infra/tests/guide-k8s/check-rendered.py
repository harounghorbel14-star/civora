"""Checks the rendered civora-guide chart (Phase 10, docs/phase-10/10 §3), read on stdin.

guide-ai's pods: in, only from the web app's server (no edge route, Q10-4), to the API port, and from Prometheus to the
metrics port only (P10-SEC4, S10-2); out, only DNS, the two databases on 5432,
Keycloak and the catalogue: no open rule, no internet. The migration Jobs: no ingress, DNS and the databases only.
The database URLs are mounted files, never environment variables; no Phase 5 drafts (P10-DEC2); the Service sends
traffic to the server's pods only. With --models: the models' volume is read-only and the larger resources apply.
Exit 1 with a message on the first failure.
"""
import sys

import yaml

models = '--models' in sys.argv[1:]
docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
by_kind = {}
for d in docs:
    by_kind.setdefault(d['kind'], []).append(d)


def fail(msg):
    sys.exit(f'check-rendered: {msg}')


def open_peer(peer):
    """A peer that would allow everyone: an empty selector, or an address block of the whole internet."""
    if not peer:
        return True
    cidr = peer.get('ipBlock', {}).get('cidr')
    return cidr in ('0.0.0.0/0', '::/0')


policies = {p['metadata']['name']: p['spec'] for p in by_kind.get('NetworkPolicy', [])}
server = policies.get('civora-guide')
migrate = policies.get('civora-guide-migrate')
if not server or not migrate:
    fail(f'expected the server and migration policies, found {sorted(policies)}')
for name, spec in (('civora-guide', server), ('civora-guide-migrate', migrate)):
    if spec.get('policyTypes') != ['Ingress', 'Egress']:
        fail(f'{name}: policyTypes must be Ingress and Egress (default deny both ways)')
    for rule in spec.get('egress', []):
        if 'to' not in rule or not rule['to'] or any(open_peer(p) for p in rule['to']):
            fail(f'{name}: an egress rule open to every destination: {rule}')
        if not rule.get('ports'):
            fail(f'{name}: an egress rule on every port: {rule}')
    for rule in spec.get('ingress', []):
        if 'from' not in rule or not rule['from'] or any(open_peer(p) for p in rule['from']):
            fail(f'{name}: an ingress rule open to every source: {rule}')

if server['podSelector']['matchLabels'].get('app.kubernetes.io/component') != 'server':
    fail('the server policy must select the server pods only')
ingress = server.get('ingress', [])
sources = [p for r in ingress for p in r['from']]
if any('namespaceSelector' in p and p['namespaceSelector']['matchLabels'].get('kubernetes.io/metadata.name') == 'ingress' for p in sources):
    fail('guide-ai is open to the edge gateway: that is the founder\'s decision (Q10-4)')
for rule in ingress:
    if sorted(p['port'] for p in rule['ports']) not in (['http'], ['metrics']):
        fail(f'an ingress rule opens more than the API port or the metrics port: {rule}')
api = [p for r in ingress if [x['port'] for x in r['ports']] == ['http'] for p in r['from']]
if [p.get('podSelector', {}).get('matchLabels') for p in api] != [{'app.kubernetes.io/name': 'civora-web'}]:
    fail(f'guide-ai takes requests from the web app\'s server only, found {api}')
scrapers = [p for r in ingress if [x['port'] for x in r['ports']] == ['metrics'] for p in r['from']]
if scrapers != [{'namespaceSelector': {'matchLabels': {'kubernetes.io/metadata.name': 'observability'}}, 'podSelector': {'matchLabels': {'app.kubernetes.io/name': 'prometheus'}}}]:
    fail(f'the metrics port is for Prometheus only, found {scrapers}')

ports = lambda rule: sorted((p['port'], p['protocol']) for p in rule['ports'])
egress = server['egress']
kinds = []
for rule in egress:
    pts = ports(rule)
    if pts == [(53, 'TCP'), (53, 'UDP')]:
        kinds.append('dns')
    elif pts == [(5432, 'TCP')]:
        kinds.append('databases')
    elif any('namespaceSelector' in p and p['namespaceSelector']['matchLabels'].get('kubernetes.io/metadata.name') == 'keycloak' for p in rule['to']):
        kinds.append('keycloak')
    else:
        kinds.append('catalogue')
if kinds != ['dns', 'databases', 'keycloak', 'catalogue']:
    fail(f'guide-ai\'s egress must be DNS, the databases, Keycloak and the catalogue, in that order; found {kinds}')
if migrate.get('ingress') != []:
    fail('the migration Jobs take no requests')
if [ports(r) for r in migrate['egress']] != [[(53, 'TCP'), (53, 'UDP')], [(5432, 'TCP')]]:
    fail('the migration Jobs reach DNS and the databases only')

deployment = by_kind['Deployment'][0]['spec']['template']['spec']
container = deployment['containers'][0]
env = {e['name']: e.get('value') for e in container['env']}
if any(n in env for n in ('GUIDE_PUBLIC_DATABASE_URL', 'GUIDE_STORE_DATABASE_URL', 'DATABASE_URL')):
    fail('a database URL in an environment variable: it is a mounted file')
if any('valueFrom' in e for e in container['env']):
    fail('a Secret in an environment variable: Secrets are mounted files')
if env.get('GUIDE_TRUST_PROXY') not in ('true', 'false'):
    fail('GUIDE_TRUST_PROXY must be set, true or false')
if 'GUIDE_DRAFTS_DIR' in env or 'COUNTRY_PACKS_DIR' in env or 'GUIDE_LOCAL_JWKS_FILE' in env:
    fail('a dev or test setting in the chart (P10-DEC2)')
secrets = {v['name']: v['secret']['secretName'] for v in deployment['volumes'] if 'secret' in v}
if secrets.get('public-db') == secrets.get('store-db'):
    fail('the corpus and the guide store must use different Secrets (P10-A2)')
security = container['securityContext']
if not (security.get('readOnlyRootFilesystem') and security.get('allowPrivilegeEscalation') is False and security['capabilities']['drop'] == ['ALL']):
    fail(f'the container is not restricted: {security}')
if deployment.get('automountServiceAccountToken') is not False:
    fail('the service account token is mounted')
services = {s['metadata']['name']: s['spec'] for s in by_kind['Service']}
if sorted(services) != ['civora-guide', 'civora-guide-metrics']:
    fail(f'expected the API and the metrics Services, found {sorted(services)}')
for name, spec in services.items():
    if spec['selector'].get('app.kubernetes.io/component') != 'server':
        fail(f'{name} must select the server pods only (not the migration Jobs)')
if [p['targetPort'] for p in services['civora-guide']['ports']] != ['http'] or [p['targetPort'] for p in services['civora-guide-metrics']['ports']] != ['metrics']:
    fail('the API Service routes the API port only, the metrics Service the metrics port only')
if env.get('GUIDE_METRICS_PORT') != str(next(p['containerPort'] for p in container['ports'] if p['name'] == 'metrics')):
    fail('GUIDE_METRICS_PORT must be the container\'s metrics port')
for job in by_kind.get('Job', []):
    labels = job['spec']['template']['metadata']['labels']
    if labels.get('app.kubernetes.io/component') != 'migrate':
        fail('a migration Job\'s pods must be labelled component=migrate')
    if any('valueFrom' in e for c in job['spec']['template']['spec']['containers'] for e in c.get('env', [])):
        fail('a Secret in a Job\'s environment variable')

mounts = {m['name']: m for m in container['volumeMounts']}
if models:
    claim = [v for v in deployment['volumes'] if v['name'] == 'models']
    if not claim or claim[0]['persistentVolumeClaim'].get('readOnly') is not True or mounts['models'].get('readOnly') is not True:
        fail('the models\' volume must be mounted read-only')
    if env.get('GUIDE_MODELS_DIR') != '/models':
        fail('GUIDE_MODELS_DIR must name the models\' volume')
    if container['resources']['requests']['memory'] != '3Gi':
        fail(f'the models need the larger resources, found {container["resources"]}')
elif 'models' in mounts or 'GUIDE_MODELS_DIR' in env:
    fail('no models are configured: no models\' volume and no GUIDE_MODELS_DIR')
print('check-rendered: ok')
