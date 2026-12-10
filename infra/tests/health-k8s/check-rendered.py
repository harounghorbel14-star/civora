#!/usr/bin/env python3
"""Static checks on the rendered civora-health chart (stdin): run by infra/scripts/validate-manifests.sh.

The runtime proof is infra/tests/health-k8s/run.sh (k3s with NetworkPolicy enforcement); these checks catch a template
change that would open a path before any cluster is started:
  - a namespace-wide default deny (ingress and egress) exists;
  - every workload of the chart (Deployment, StatefulSet, Job) is selected by a policy of its own;
  - no ingress rule admits a namespace other than the ones named in values (health-ingress, observability), and no
    ingress rule is open to everything;
  - no egress rule is open to everything (an empty `to` or 0.0.0.0/0);
  - nothing but Medplum reaches Valkey, nothing but the bridge and the provisioning job reach Medplum, and the bridge
    is reached on its API port from the gateway only;
  - every container runs as non-root with a read-only root file system and no capabilities.
Usage: helm template ... | check-rendered.py [allowed ingress namespace ...]
"""
import sys

import yaml

allowed_ns = set(sys.argv[1:]) or {"health-ingress", "observability"}
docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
pols = [d for d in docs if d["kind"] == "NetworkPolicy"]
work = [d for d in docs if d["kind"] in ("Deployment", "StatefulSet", "Job")]
errors = []


def name_of(sel):
    return (sel or {}).get("matchLabels", {}).get("app.kubernetes.io/name")


deny = [p for p in pols if p["spec"].get("podSelector") == {} and not p["spec"].get("ingress") and not p["spec"].get("egress")]
if not deny or set(deny[0]["spec"].get("policyTypes", [])) != {"Ingress", "Egress"}:
    errors.append("no namespace-wide default deny for both ingress and egress")

by_target = {name_of(p["spec"].get("podSelector")): p for p in pols if name_of(p["spec"].get("podSelector"))}
for w in work:
    n = w["spec"]["template"]["metadata"]["labels"]["app.kubernetes.io/name"]
    if n not in by_target:
        errors.append(f"{w['kind']} {w['metadata']['name']}: no NetworkPolicy selects its pods")
    spec = w["spec"]["template"]["spec"]
    for c in spec.get("initContainers", []) + spec["containers"]:
        sc = c.get("securityContext", {})
        if not (spec.get("securityContext", {}).get("runAsNonRoot") and sc.get("readOnlyRootFilesystem")
                and sc.get("allowPrivilegeEscalation") is False and sc.get("capabilities", {}).get("drop") == ["ALL"]):
            errors.append(f"{w['metadata']['name']}/{c['name']}: not non-root, read-only, no escalation, no capabilities")

for p in pols:
    pn = p["metadata"]["name"]
    for r in p["spec"].get("ingress", []):
        if not r.get("from"):
            errors.append(f"{pn}: an ingress rule open to every source")
        for f in r.get("from", []):
            ns = f.get("namespaceSelector", {}).get("matchLabels", {}).get("kubernetes.io/metadata.name")
            if "namespaceSelector" in f and ns not in allowed_ns:
                errors.append(f"{pn}: ingress from namespace {ns or 'any'}")
            if "ipBlock" in f:
                errors.append(f"{pn}: ingress from an address block")
    for r in p["spec"].get("egress", []):
        if not r.get("to"):
            errors.append(f"{pn}: an egress rule open to every destination")
        for t in r.get("to", []):
            if t.get("ipBlock", {}).get("cidr") in ("0.0.0.0/0", "::/0"):
                errors.append(f"{pn}: egress to the whole internet")


def sources(target, port):
    p = by_target.get(target)
    found = set()
    for r in (p["spec"].get("ingress", []) if p else []):
        if port in [x["port"] for x in r.get("ports", [])]:
            for f in r.get("from", []):
                found.add(name_of(f.get("podSelector")) or f.get("namespaceSelector", {}).get("matchLabels", {})
                          .get("kubernetes.io/metadata.name"))
    return found


medplum_port = next((x["port"] for r in by_target["medplum"]["spec"]["ingress"] for x in r["ports"]), None)
checks = {
    ("health-valkey", 6379): {"medplum"},
    ("medplum", medplum_port): {"health-bridge", "medplum-provision"},
    ("health-bridge", 3100): {"health-gateway"},
    ("health-bridge", 9464): {"prometheus"},
}
for (target, port), want in checks.items():
    got = sources(target, port)
    if got != want:
        errors.append(f"{target}:{port} reachable from {sorted(x or '?' for x in got)}, expected {sorted(want)}")
for target in ("health-valkey", "health-source-sim"):
    if target in by_target and by_target[target]["spec"].get("egress"):
        errors.append(f"{target}: has egress (expected none)")

if errors:
    print("\n".join(errors))
    sys.exit(1)
print(f"{len(pols)} policies, {len(work)} workloads: ok")
