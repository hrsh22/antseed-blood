# antseed-blood

An unofficial rewrite of the [Antseed](https://github.com/Antseed/antseed) gateway in
[Blood](https://blood-lang.org), to make it use far less memory.

The gateway is the program your apps talk to. It checks the key, applies your rules and spending caps,
and writes the log. This one does that in about 5 MiB instead of about 250. Everything else stays
Antseed's own, unchanged: the buyer that finds sellers and pays them, the contracts, and the console.

**Early and experimental.** Nobody has audited it. It isn't made or endorsed by the Antseed team, and
Blood itself is pre-release. Keep a copy of `~/.antseed` before you try it on a gateway you rely on.

## Memory

Both gateways with the same fake buyer, on an Apple silicon Mac. The real buyer needs its own memory on top,
in both cases.

| | This gateway | Antseed's gateway |
|---|---|---|
| Doing nothing | 5 MiB | 252 MiB |
| 100 streamed answers at once | 16 MiB | 319 MiB |
| After 13,000 to 16,000 more short requests | 24 MiB | 441 MiB |
| Time to the first byte, half / 99% of requests | 28 / 36 ms | 31 / 38 ms |
| A short request, 20 at once, half / 99% | 3.1 / 6.8 ms | 5.6 / 11.1 ms |
| Processor time per short request | 0.16 ms | 0.34 ms |

The buyer is Antseed's own, but this gateway starts it with a Node setting that makes it keep less memory for
itself (`--max-semi-space-size=2`). With a local seller, that took the real buyer from 229 to 161 MiB when
idle, and from 341 to 215 MiB after 1,200 requests, without making it slower. To choose another size, put
that option in `NODE_OPTIONS`.

On Linux, Antseed's gateway needs less than this table shows. We haven't compared the two there yet.

## Try it

You need Antseed 0.1.294 (`npm install -g @antseed/cli@0.1.294`) and a gateway key made with it. To build,
you need Clang (on a Mac, `xcode-select --install`) and [Blood](https://blood-lang.org) 0.0.30.

```sh
curl -fsSL https://blood-lang.org/install.sh | sh
export PATH="$HOME/.blood/bin:$PATH"
mkdir -p build
blood build gateway.main -o build/gateway
./build/gateway
```

Stop Antseed's own gateway first. This one takes its place: the same port, keys, database and settings,
and it starts Antseed's buyer itself. To go back, stop it and run `antseed gateway start` again.

`./build/gateway --help` lists the options. They match `antseed gateway start`. If your wallet has a
passphrase, set `ANTSEED_PASSPHRASE` or `ANTSEED_PASSPHRASE_FILE`, because this gateway can't ask for it.

## Who does what

| | |
|---|---|
| Chat, messages, responses, images, speech, models, credits | This gateway |
| Keys, routing rules, presets, spending caps, the log | This gateway |
| Console, `/v1/key`, top-ups, videos | Antseed's gateway, started when someone needs it and stopped after 10 quiet minutes |
| Finding sellers, choosing one, paying | Antseed's buyer, always |

While Antseed's gateway runs, its memory counts too. It keeps running as long as you have alerts set up or
a top-up is pending. With an OpenTelemetry endpoint set, it answers every request.

### What is different

- It accepts one Antseed database version, 24. It refuses a newer one, so update both together.
- If a stored routing rule can't be read, the request fails. Antseed's gateway ignores the rule.
- It listens on IPv4 only, and every request gets a connection of its own.
- Alerts about refused requests or missing credits aren't sent for requests it answers itself. Other alerts can come a little later.
- Open video jobs and open chats don't see each other's reserved amounts, so together they can go slightly over a cap.

## Tests

```sh
blood test                                                    # no network needed
node --no-warnings tools/compare.mjs ../antseed-upstream      # both gateways side by side
node --no-warnings tools/children.mjs ../antseed-upstream     # starting and stopping the buyer
node --no-warnings tools/whole.mjs ../antseed-upstream        # with Antseed's real buyer and a local seller
```

`compare.mjs` sends 98 kinds of requests to both gateways. It compares the answers, what reaches the
buyer, the log and the recorded payments. The buyer is a fake one, so nothing is bought, and your
`~/.antseed` is never touched. The last three need Node 24, pnpm, and Antseed next to this folder:

```sh
git clone https://github.com/Antseed/antseed ../antseed-upstream
cd ../antseed-upstream
git checkout d85f9a167
pnpm install --frozen-lockfile --filter "@antseed/cli..."
pnpm --filter "@antseed/cli..." run build
```

The `vectors_tests.blood` files hold answers produced by the official code, and `blood test` compares
against them. `tools/gateway-vectors.mjs` and `tools/vectors.mjs` make them again.

## Also here: asking a seller directly

`antseed/` is an earlier experiment: a small program that asks one seller you name, over Antseed's
encrypted connection. It can't pay, so it only works with sellers that serve for free. The gateway doesn't
use it, and it's on hold.

```sh
blood build antseed.main -o build/antseed
node tools/seller.mjs ../antseed-upstream     # a local seller with a fake model. Prints its address and peer id
./build/antseed ask --seller HOST:PORT --peer PEER_ID --model NAME "Hello"
```

## Contributing

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Report
security problems privately, as [SECURITY.md](SECURITY.md) describes.

## License

GPL-3.0, like Antseed, whose code this is based on. See [LICENSE](LICENSE), and
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for the other code it uses.
