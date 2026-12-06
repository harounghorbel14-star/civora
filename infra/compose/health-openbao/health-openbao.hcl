# The health cluster's own key service (finding S7-3; ADR-012: health keys are separate from the core's). Dev cell.
# The bridge's signing, field and patient-code keys live here, in the Transit engine, and are not exportable.
ui = false
api_addr = "http://health-openbao:8200"

storage "file" {
  path = "/openbao/file"
}

# Dev cell: plain HTTP on the internal network health-keys only (no published port). In the cell: TLS (Helm chart).
listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_disable = true
}

# Dev cell: auto-unseal with a static key from a local file (.generated/, never committed), so a restart needs no
# operator. In the cell the seal is a KMS or HSM seal and the recovery shares are split among custodians (ADR-012).
seal "static" {
  current_key_id = "health-dev-1"
  current_key    = "file:///run/secrets/health-openbao-unseal"
}

# Every request and answer, with secret values HMACed, to the container's log (OpenBao 2.4 configures audit devices here,
# not through its API). Each signature, encryption, decryption and code hash by the bridge is in it.
audit "file" "stdout" {
  options {
    file_path = "stdout"
  }
}
