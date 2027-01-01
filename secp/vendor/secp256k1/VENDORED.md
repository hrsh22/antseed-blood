# Vendored libsecp256k1

Source: https://github.com/bitcoin-core/secp256k1, tag `v0.7.1`, commit
`1a53f4961f337b4d166c25fce72ef0dc88806618`. Licensed MIT (see `COPYING`).

Files are unmodified. Only what the build needs is kept: the library, its
precomputed tables, and the ECDSA recovery module. Tests, benchmarks and the
other modules were left out.

To update: check out the new tag, copy the same files over, run `blood test`,
and change the tag and commit above.
