# antseed-blood

An unofficial rewrite of the [Antseed](https://github.com/Antseed/antseed) buyer in
[Blood](https://blood-lang.org), to see how little memory it can use.

**Early and experimental. It can't pay yet, so it only works with sellers that serve for free. Don't
give it a wallet with money in it.** It isn't made or endorsed by the Antseed team, and Blood itself
is pre-release.

## Status

| Step | | |
|---|---|---|
| 1 | Signatures and message formats, byte for byte the same as the official code | Done |
| 2 | Encrypted connection to a seller you name, with streamed chat answers | Done |
| 3 | Payments, on a local test blockchain | Next |
| 4 | Finding sellers and choosing one | |
| 5 | Running under the official gateway in place of its buyer | |

The first version is for chat completions only: no images, video, speech or WebRTC.

## Try it

You need Clang (on a Mac, `xcode-select --install`) and [Blood](https://blood-lang.org). This
project uses Blood 0.0.30. If you have another version, it offers to download the right one.

```sh
curl -fsSL https://blood-lang.org/install.sh | sh
export PATH="$HOME/.blood/bin:$PATH"
mkdir -p build
blood build antseed.main -o build/antseed
./build/antseed ask --seller HOST:PORT --peer PEER_ID --model NAME "Hello"
```

To run an official seller of your own to talk to, with a fake model that repeats what you say, build
[Antseed](https://github.com/Antseed/antseed) 0.1.294 next to this folder and start it. This needs Node
24 and pnpm:

```sh
git clone https://github.com/Antseed/antseed ../antseed-upstream
cd ../antseed-upstream
git checkout d85f9a167
pnpm install --frozen-lockfile --filter "@antseed/node..."
pnpm --filter "@antseed/node..." run build
cd -
node tools/seller.mjs ../antseed-upstream
```

It prints the address and peer id to use. Only your machine can reach it.

## Memory

Peak memory for asking one local seller one question, on an Apple silicon Mac:

| | Peak |
|---|---|
| This program | 2.6 MiB |
| The official `@antseed/node` library | 129 MiB |

This is not a fair total yet. The official library also runs peer discovery, storage and payments,
which this program doesn't have. The comparison that counts is step 5, with both doing the same work.

## Tests

```sh
blood test                                 # no network needed
node tools/live.mjs ../antseed-upstream    # against an official seller, after a build
```

`antseed/vectors_tests.blood` holds answers produced by the official code, and the tests compare
against them. To make them again: `node tools/vectors.mjs ../antseed-upstream`.

## Security

Every connection is encrypted, and a seller that can't encrypt is refused. The seller must prove it owns
the peer id you asked for. Nobody has audited this code. [SECURITY.md](SECURITY.md) says what to know
before you rely on it, and how to report a problem privately.

## Contributing

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

GPL-3.0, like Antseed, whose code this is based on. See [LICENSE](LICENSE), and
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for the other code it uses.
