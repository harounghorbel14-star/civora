#!/usr/bin/env python3
"""Every service with numbers is really read by Prometheus (finding S11-15, docs/phase-11/06 section 3).

Reads rendered manifests, the Prometheus object first:
  check-scraped.py <prometheus.yaml> <monitoring namespace> <name>=<rendered chart> ...
For each chart: one ServiceMonitor, which the Prometheus object selects; it selects one Service with the port it names;
that Service selects the pods of a workload with that port; and a network policy lets the monitoring namespace reach it.
An alert on a number nobody reads never fires, and nothing else would say so.
"""
import sys
import yaml


def load(path):
    with open(path) as f:
        return [d for d in yaml.safe_load_all(f) if d]


def selects(selector, labels):
    """A label selector of matchLabels only: {} selects everything, None nothing. Anything else is not understood."""
    if selector is None:
        return False
    assert set(selector) <= {"matchLabels"}, f"selector not understood: {selector}"
    return all((labels or {}).get(k) == v for k, v in selector.get("matchLabels", {}).items())


def check(name, docs, prometheus, monitoring_ns):
    kind = lambda k: [d for d in docs if d["kind"] == k]
    monitors = kind("ServiceMonitor")
    assert len(monitors) == 1, f"{len(monitors)} ServiceMonitors: Prometheus is not told to read it"
    m = monitors[0]
    spec = prometheus["spec"]
    assert selects(spec.get("serviceMonitorSelector"), m["metadata"].get("labels")), \
        f"Prometheus takes only monitors matching {spec.get('serviceMonitorSelector')}, not this one"
    assert spec.get("serviceMonitorNamespaceSelector") == {}, "Prometheus does not look in every namespace"
    services = [s for s in kind("Service") if selects(m["spec"]["selector"], s["metadata"].get("labels"))]
    assert len(services) == 1, f"the monitor selects {len(services)} Services"
    endpoint = m["spec"]["endpoints"][0]
    assert endpoint["path"] == "/metrics", endpoint
    ports = [p for p in services[0]["spec"]["ports"] if p.get("name") == endpoint["port"]]
    assert len(ports) == 1, f"the Service has no port named {endpoint['port']}"
    target = ports[0].get("targetPort", ports[0]["port"])
    pods = [w["spec"]["template"] for k in ("Deployment", "StatefulSet") for w in kind(k)
            if selects({"matchLabels": services[0]["spec"]["selector"]}, w["spec"]["template"]["metadata"]["labels"])]
    assert len(pods) == 1, f"the Service selects {len(pods)} workloads"
    declared = [p for c in pods[0]["spec"]["containers"] for p in c.get("ports", []) if target in (p.get("name"), p["containerPort"])]
    assert len(declared) == 1, f"no container port {target}"
    same_port = {target, declared[0].get("name"), declared[0]["containerPort"]}
    policies = [p["spec"] for p in kind("NetworkPolicy") if selects(p["spec"]["podSelector"], pods[0]["metadata"]["labels"])]
    assert policies, "no network policy: every pod of the cell must have one"
    from_monitoring = {"kubernetes.io/metadata.name": monitoring_ns}
    assert any(r.get("ports") and any(p["port"] in same_port for p in r["ports"])
               and any(f.get("namespaceSelector", {}).get("matchLabels") == from_monitoring for f in r.get("from", []))
               for p in policies for r in p.get("ingress") or []), f"the network policy keeps {monitoring_ns} away from port {target}"


def main():
    prometheus_file, monitoring_ns, *charts = sys.argv[1:]
    prometheus = [d for d in load(prometheus_file) if d["kind"] == "Prometheus"][0]
    bad = 0
    for chart in charts:
        name, path = chart.split("=", 1)
        try:
            check(name, load(path), prometheus, monitoring_ns)
            print(f"{name}: read by Prometheus")
        except (AssertionError, KeyError) as e:
            print(f"{name}: NOT read by Prometheus: {e!r}")
            bad = 1
    return bad


if __name__ == "__main__":
    sys.exit(main())
