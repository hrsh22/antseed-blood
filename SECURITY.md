# Security

> [!WARNING]
> This project is early and nobody has audited it. The gateway decides who may spend your money, and how
> much. Keep little in the wallet it uses.

## Report a problem

Report it privately through
[GitHub](https://github.com/hrsh22/antseed-blood/security/advisories/new). Please don't open a public
issue or pull request. Include:

- The commit you used, and your operating system.
- What an attacker could do with it.
- The smallest example that shows it. Use made-up keys and a local seller or test blockchain, never
  other people's funds or live sellers.

We'll reply, work on a fix with you, and agree when to make it public. Only the newest commit on `main`
gets fixes.

## What counts

- The gateway accepting a wrong key, or letting a request past a rule or a spending cap.
- A client reading another client's answer, log or key.
- Anyone being able to crash the gateway, or make it use memory without limit.
- Signing or paying the wrong amount, or paying the wrong seller.
- Leaking a key, or making a signature that someone could reuse.
- Accepting a seller that isn't the one you asked for, or data that was changed on the way.
- A seller being able to crash this program, or make it use memory without limit.
- A build or CI step that runs code it shouldn't.

If the flaw is in Antseed's own protocol, contracts or apps, report it to
[Antseed](https://github.com/Antseed/antseed/security/advisories/new). If it is in the Blood compiler or
its libraries, report it to [Blood](https://github.com/anomalyco/blood/security/advisories/new). Not
sure? Report it here.

## What to know before you rely on it

- The gateway speaks plain HTTP, like Antseed's. Put it behind something that adds HTTPS before you open it
  to a network.
- It reads the passphrase of your wallet from the environment and passes it to Antseed's buyer. It never
  opens the wallet itself.
- The seller you ask can read your question and its answer. Encryption only hides them from everyone
  in between.
- The database (SQLite), signing (libsecp256k1) and encryption (AWS-LC) use established C libraries. The Blood code around
  them, and Blood's own X25519, SHA-256, Keccak and HKDF, have not been audited.
- Those C libraries run with all of this program's rights. Blood doesn't sandbox them.
