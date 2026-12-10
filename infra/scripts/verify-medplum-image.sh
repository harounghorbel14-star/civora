#!/usr/bin/env bash
# Verifies the Medplum image the health cluster runs (finding S7-4; docs/phase-7/08 §6). Medplum does not sign its
# images, so there is no publisher signature to verify; what can be checked is checked here, on the pinned digest:
#   1. the reference in infra/compose/health.compose.yaml is pinned by version AND digest;
#   2. the digest is a multi-platform index whose images (linux/amd64, linux/arm64) each carry an attestation;
#   3. the build provenance (BuildKit SLSA) of every platform names the source github.com/medplum/medplum and one commit;
#   4. that commit is the one the upstream tag v<version> points to (git ls-remote on the public repository);
#   5. an SPDX SBOM is attached and names @medplum/server at that version (saved to $OUT);
#   6. no fixable HIGH or CRITICAL vulnerability (Trivy), except the dated, justified entries of
#      infra/supply-chain/medplum.trivyignore.yaml (an expired entry counts again).
# The provenance is an unsigned statement stored next to the image: it shows WHAT the publisher says it built, not that
# the publisher said it. The compensating control is CIVORA's: the CI job "third-party image medplum" mirrors the
# verified digest to CIVORA's registry and signs it (keyless) on main; admission accepts only signed images (ADR-027).
# Needs: docker with buildx, git, python3. Env: OUT (default ./medplum-verification), TRIVY_IMAGE, TRIVY_DOCKER_ARGS.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
out="${OUT:-$PWD/medplum-verification}"; mkdir -p "$out"
trivy_image="${TRIVY_IMAGE:-aquasec/trivy:0.65.0}"
source_repo="https://github.com/medplum/medplum"
fail=0
ok() { echo "  ok   $*"; }
bad() { echo "  FAIL $*"; fail=1; }

ref="$(grep -oE 'medplum/medplum-server:[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}' "$root/infra/compose/health.compose.yaml" | sort -u)"
[ "$(wc -l <<<"$ref")" = 1 ] && [ -n "$ref" ] || { echo "  FAIL the compose file must name one Medplum image, pinned by version and digest"; exit 1; }
version="${ref#*:}"; version="${version%@*}"; digest="${ref#*@}"
image="docker.io/medplum/medplum-server@$digest"
echo "Medplum image verification: $ref"
ok "pinned by version ($version) and digest"

docker buildx imagetools inspect --raw "$image" > "$out/index.json"
docker buildx imagetools inspect "$image" --format '{{json .Provenance}}' > "$out/provenance.json"
docker buildx imagetools inspect "$image" --format '{{json .SBOM}}' > "$out/sbom.spdx.json"

python3 - "$out" "$source_repo" "$version" <<'PY' > "$out/checks.txt" || true
import json, re, sys
out, repo, version = sys.argv[1:4]
idx = json.load(open(f"{out}/index.json")); prov = json.load(open(f"{out}/provenance.json")); sbom = json.load(open(f"{out}/sbom.spdx.json"))
res = []
def check(ok, msg): res.append(("ok  " if ok else "FAIL") + " " + msg)
ms = idx.get("manifests", [])
plats = {f"{m['platform']['os']}/{m['platform']['architecture']}": m["digest"] for m in ms if m.get("platform", {}).get("os") not in (None, "unknown")}
att = {m.get("annotations", {}).get("vnd.docker.reference.digest") for m in ms if m.get("annotations", {}).get("vnd.docker.reference.type") == "attestation-manifest"}
check(idx.get("mediaType") == "application/vnd.oci.image.index.v1+json" and {"linux/amd64", "linux/arm64"} <= set(plats),
      f"an OCI index with linux/amd64 and linux/arm64 ({', '.join(sorted(plats))})")
check(all(d in att for d in plats.values()), "every platform image carries an attestation manifest")
revs = set()
for p in ("linux/amd64", "linux/arm64"):
    vcs = prov.get(p, {}).get("SLSA", {}).get("runDetails", {}).get("metadata", {}).get("buildkit_metadata", {}).get("vcs", {})
    src = prov.get(p, {}).get("SLSA", {}).get("buildDefinition", {}).get("externalParameters", {}).get("configSource", {}).get("path")
    good = vcs.get("source") == repo and re.fullmatch(r"[0-9a-f]{40}", vcs.get("revision", "")) is not None and src == "Dockerfile"
    check(good, f"{p} provenance: source {vcs.get('source')}, commit {vcs.get('revision')}, {src}")
    revs.add(vcs.get("revision"))
check(len(revs) == 1, "one commit for every platform")
spdx = sbom.get("linux/amd64", {}).get("SPDX", {})
pk = spdx.get("packages", [])
check(spdx.get("spdxVersion") == "SPDX-2.3" and len(pk) > 100, f"SPDX SBOM attached ({len(pk)} packages)")
check(any(x.get("name") == "@medplum/server" and x.get("versionInfo") == version for x in pk), f"the SBOM names @medplum/server {version}")
json.dump(spdx, open(f"{out}/sbom-linux-amd64.spdx.json", "w"))
print("\n".join(res))
print("REVISION " + (revs.pop() if len(revs) == 1 else ""))
PY
while read -r line; do
  case "$line" in
    "ok  "*) ok "${line#ok   }" ;;
    FAIL*) bad "${line#FAIL }" ;;
    REVISION*) revision="${line#REVISION }" ;;
  esac
done < "$out/checks.txt"
[ -n "${revision:-}" ] || bad "no single provenance commit"

upstream="$(git ls-remote "$source_repo" "refs/tags/v$version" "refs/tags/v$version^{}" | awk '{print $1}' | tail -1)"
if [ -n "${revision:-}" ] && [ "$upstream" = "$revision" ]; then ok "upstream tag v$version is commit $upstream: the image was built from the released source"
else bad "upstream tag v$version is ${upstream:-missing}, the provenance names ${revision:-nothing}"; fi

if docker buildx imagetools inspect "docker.io/medplum/medplum-server:sha256-${digest#sha256:}.sig" >/dev/null 2>&1; then
  echo "  note a publisher signature exists now: verify it (cosign) and record the identity in docs/phase-7/08 §6"
else
  echo "  note no publisher signature (Medplum does not sign its images); CIVORA signs the verified digest (job third-party image medplum)"
fi

# Vulnerabilities in the linux/amd64 image (what the cluster runs), with the dated exceptions. One database download,
# shared by the three runs; the two controls show the gate is live: without the exceptions, or with them expired, the
# scan must fail.
mkdir -p "$out/ignore"
cache="medplum-trivy-cache-$$"   # a volume of its own: the scanner runs as root, the runner cannot delete its files
docker volume create "$cache" >/dev/null
trap 'docker volume rm -f "$cache" >/dev/null 2>&1 || true' EXIT
cp "$root/infra/supply-chain/medplum.trivyignore.yaml" "$out/ignore/current.yaml"
sed -E 's/expired_at: [0-9-]+/expired_at: 2020-01-01/' "$out/ignore/current.yaml" > "$out/ignore/expired.yaml"
printf 'vulnerabilities: []\n' > "$out/ignore/none.yaml"
chmod -R a+rwX "$out"
scan() {  # $1 = ignore file, $2 = report; exit 0 = nothing left, 3 = findings left
  docker run --rm ${TRIVY_DOCKER_ARGS:-} -v /var/run/docker.sock:/var/run/docker.sock -v "$out:/out" -v "$cache:/cache" -e TRIVY_CACHE_DIR=/cache \
    "$trivy_image" image --platform linux/amd64 --severity HIGH,CRITICAL --ignore-unfixed --scanners vuln $3 \
    --ignorefile "/out/ignore/$1" --format json --output "/out/$2" --exit-code 3 -q "$image"
}
set +e
scan current.yaml trivy.json ""; rc=$?
scan none.yaml trivy-no-exceptions.json --skip-db-update; rc_none=$?
scan expired.yaml trivy-expired.json --skip-db-update; rc_expired=$?
set -e
if [ "$rc_none" = 3 ] && [ "$rc_expired" = 3 ]; then ok "control: without the exceptions, or with them expired, the scan fails"
else bad "control: the scan must fail without the exceptions (exit $rc_none) and with them expired (exit $rc_expired)"; fi
if [ "$rc" = 0 ]; then ok "no fixable HIGH or CRITICAL vulnerability outside the dated exceptions (infra/supply-chain/medplum.trivyignore.yaml)"
elif [ "$rc" = 3 ]; then
  bad "fixable HIGH or CRITICAL vulnerabilities outside the exceptions:"
  python3 -c "import json,sys; [print('       ', v['VulnerabilityID'], v['PkgName'], v['InstalledVersion'], '->', v.get('FixedVersion'), v['Severity']) for r in json.load(open(sys.argv[1])).get('Results', []) for v in (r.get('Vulnerabilities') or [])]" "$out/trivy.json"
else bad "the vulnerability scan did not run (exit $rc)"; fi
exit $fail
