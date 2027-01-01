# Third-party notices

antseed-blood is licensed under [GPL-3.0](LICENSE). It is based on, includes or links the work below.

| Work | Used for | Where it is | License |
|---|---|---|---|
| [Antseed](https://github.com/Antseed/antseed) 0.1.294, commit `d85f9a167` | The code this is based on | Rewritten in Blood from January 2027 on, in `gateway/` and `antseed/` | GPL-3.0 |
| [libsecp256k1](https://github.com/bitcoin-core/secp256k1) 0.7.1 | Signing | Unmodified copy in `secp/vendor/secp256k1` | MIT, in [its COPYING file](secp/vendor/secp256k1/COPYING) |
| [SQLite](https://www.sqlite.org) 3.51.2 | The gateway's database | Unmodified copy in `sqlite/vendor/sqlite3` | [Public domain](https://www.sqlite.org/copyright.html) |
| [Blood](https://github.com/anomalyco/blood) 0.0.30 | Standard library, runtime and the `crypto` packages | Added by the compiler during a build | MIT, plus [its own notices](https://github.com/anomalyco/blood/blob/v0.0.30/THIRD-PARTY-NOTICES.md) |
| [AWS-LC](https://github.com/aws/aws-lc) 5.19.0 | Encryption | Downloaded and linked by `crypto.awslc` during a build | Apache-2.0 and ISC, with some MIT parts |
| [Argon2](https://github.com/P-H-C/phc-winner-argon2) 20190702 | Not used, but comes with `crypto.awslc` | Same as AWS-LC | CC0-1.0 or Apache-2.0 |

This repo only publishes source code. If you share a built program, you must include these licenses
with it. The full texts for AWS-LC and Argon2 are in the `licenses` folder of the archive that Blood
downloads, under `~/.cache/blood/v1/pkgs/native/`.
