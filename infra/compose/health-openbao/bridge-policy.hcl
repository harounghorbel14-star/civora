# The health bridge's policy in the health OpenBao (S7-3): the operations it needs on its three keys, nothing else.
# No export, no backup, no key configuration, no other key, no other mount. Reading the signing key returns its public
# halves only (the key is not exportable).
path "transit/sign/health-signing" {
  capabilities = ["update"]
}
path "transit/keys/health-signing" {
  capabilities = ["read"]
}
path "transit/encrypt/health-field" {
  capabilities = ["update"]
}
path "transit/decrypt/health-field" {
  capabilities = ["update"]
}
path "transit/hmac/health-code" {
  capabilities = ["update"]
}
