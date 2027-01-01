# Vendored SQLite

`sqlite3.c` and `sqlite3.h` from SQLite 3.51.2, unmodified.

- Source: https://www.sqlite.org/2026/sqlite-amalgamation-3510200.zip
- SHA-256 of the zip: `6e2a845a493026bdbad0618b2b5a0cf48584faab47384480ed9f592d912f23ec`
- Version id: `2026-01-09 17:27:48 b270f8339eb13b504d0b2ba154ebca966b7dde08e40c3ed7d559749818cb2075`

Antseed 0.1.294 uses the same version, through better-sqlite3 12.6.2. Both programs open the same
database file, so keep the versions close.

SQLite is in the public domain: https://www.sqlite.org/copyright.html
