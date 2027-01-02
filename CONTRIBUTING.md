# Contributing

Thanks for helping. This is a small, early project, so small and focused changes are the easiest to
accept.

## Before you start

- **Found a bug?** Open an issue, or go straight to a pull request with a test that fails without your
  fix.
- **Want to add something?** Open an issue first, so nobody builds something that won't be merged. The
  goal is the gateway. Antseed's buyer, sellers and contracts stay Antseed's own.
- **Found a security problem?** Report it privately, as [SECURITY.md](SECURITY.md) describes. Never in
  a public issue or pull request.
- **Problem with the official Antseed app, or with Blood itself?** Report it to
  [Antseed](https://github.com/Antseed/antseed/issues) or [Blood](https://github.com/anomalyco/blood/issues).

## Making a change

Install Blood 0.0.30 as the [README](README.md#try-it) shows, then run what CI runs:

```sh
blood check
blood test
blood lint
mkdir -p build && blood build gateway.main -o build/gateway && blood build antseed.main -o build/antseed
# These need Antseed next to this folder, as the README shows.
node --no-warnings tools/compare.mjs ../antseed-upstream
node --no-warnings tools/children.mjs ../antseed-upstream
node --no-warnings tools/whole.mjs ../antseed-upstream
node tools/live.mjs ../antseed-upstream
# Anything on the way to a paid seller. Needs Foundry. Uses a local chain and no real money.
node tools/build-buyer.mjs ../antseed-upstream
node tools/paid.mjs ../antseed-upstream --buyer build/buyer-cli
```

To follow a newer Antseed release, run `node tools/upstream.mjs --diff COMMIT`. It lists the official
files this code follows that have changed, and where. Port or rule out each one, then move the pins
with `--to COMMIT --reviewed`.

Two rules matter more than the rest:

1. **The official code decides.** This program must answer, send and sign exactly what official
   Antseed does. Anything new needs a test against the official code's own answer, in `tools/compare.mjs`
   or a vectors file. Don't type expected bytes by hand.
2. **Never test with real money.** No mainnet, no real wallet, no real keys, not even in a screenshot
   or a log.

[AGENTS.md](AGENTS.md) has the layout of the code and the remaining rules. They apply to people and to
AI agents alike. If an agent wrote your change, read it and run it yourself before you open it.

## Pull requests

- One change per pull request. Say what changed, why, and what you ran.
- Title it like `fix(link): answer a late ping` or `feat(payment): open a channel`. Use `feat`, `fix`,
  `perf`, `refactor`, `test`, `docs` or `ci`, then the part of the code. Each pull request is squashed
  into one commit with that title.
- CI must pass on Linux and macOS.

## License

By contributing, you agree that your work is licensed under this repo's [GPL-3.0 license](LICENSE).
