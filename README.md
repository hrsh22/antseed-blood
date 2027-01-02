# antseed-blood

An unofficial [Blood](https://blood-lang.org) implementation of the
[Antseed](https://github.com/Antseed/antseed) gateway and a buyer for free sellers.

The gateway is the program your apps talk to. It checks the key, applies your rules and spending caps,
and writes the log. It starts Antseed's account buyer by default. The
[native buyer](docs/native-buyer.md) can serve explicitly configured free sellers without
a resident Node process. Antseed handles account payments, contracts, the full management console and sign-in.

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

For the default account path, the gateway starts Antseed's buyer with a Node setting that makes it keep less memory for
itself (`--max-semi-space-size=2`). With a local seller, that took the real buyer from 229 to 161 MiB when
idle, and from 341 to 215 MiB after 1,200 requests, without making it slower. To choose another size, put
that option in `NODE_OPTIONS`.

On Linux, Antseed's gateway needs less than this table shows. We haven't compared the two there yet.

With the signed-in overview open in Chrome for 15 minutes, the Blood gateway and its helper
finished at 167.4 MiB before moving the console polls and 6.9 MiB afterward. The helper exited
after two minutes and stayed down. Both local runs made 31 status reads, four branding reads
and two update reads. This counts resident memory for the two gateway processes only. The buyer
and browser are separate, and any other work for the helper can keep it running.

### Local migration measurements

Blood gateway `323ef52` and `b6468a3` on Apple M4, macOS, Blood 0.0.30, Node 24.15.0 and
Antseed 0.1.294. Both runs used the same Antseed checkout. These timings cover local work only.
The browser used the installed Antseed UI. A free loopback seller answered the chat.

| Work | Before | After |
|---|---:|---:|
| Key holder, first visible heading | 879 ms | 148 ms |
| Member, first visible heading | 1,918 ms | 136 ms |
| Owner, first visible heading | 1,140 ms | 106 ms |
| Count 500 bytes of text | 0.587 ms | 0.289 ms |
| Count 100 kB of text | 4.275 ms | 0.437 ms |
| Count 1,000 messages | 1.247 ms | 0.477 ms |
| Count and send a 100 kB chat | 15.663 ms | 9.996 ms |

The first three rows show one fresh Chrome context per role. They stop at the heading, while
additional reads can still be in flight. The helper launched on all three visits before and only
on the owner's visit after. The last four rows are medians of 31 requests per case after five
warmups, including the HTTP client.

The stream fixture compares the same baseline with the subsequent event loop changes.
It verifies that every client gets each event in order. The entries below are
medians of three runs per binary, each with 100 measured rounds. Memory and CPU cover the gateway
process alone. Round times include the local client, simulated buyer and the slowest connection.

| Streams | RSS before → after (MiB) | CPU before → after (s) | Round p50 (ms) | Round p95 (ms) |
|---:|---:|---:|---:|---:|
| 64 | 8.1 → 6.2 | 0.03 → 0.03 | 0.69 → 0.72 | 1.34 → 1.21 |
| 512 | 29.9 → 13.8 | 0.20 → 0.21 | 4.98 → 5.95 | 5.88 → 7.83 |
| 1024 | 54.7 → 21.9 | 0.44 → 0.40 | 10.94 → 10.80 | 13.66 → 13.24 |
| 2048 | 104.1 → 39.8 | 1.16 → 0.83 | 22.67 → 21.76 | 30.13 → 30.69 |

At 2,048 streams, removing redundant session scans brought CPU time down from the intermediate
0.94 s to 0.83 s. Memory fell consistently across the tested loads. Latency varied. At 512 streams
both the median and the 95th percentile were higher than the original baseline. See [Tests](#tests)
for the fixtures and their sample sizes.

## Try it

You need Antseed 0.1.295 (`npm install -g @antseed/cli@0.1.295`) and a gateway key made with it. To build,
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
| Free prompt token counts | This gateway for supported inputs, otherwise the buyer |
| Keys, routing rules, presets, spending caps, the log | This gateway |
| `GET /v1/key`, `GET /v1/key/savings` | This gateway with the local buyer extension, otherwise Antseed's gateway |
| Console HTML, deep links and built assets | This gateway with a recognized Antseed installation |
| Signed-in profile and visible API keys | This gateway for supported sessions and key lists |
| Console usage reports and request history | This gateway for supported reads with a valid session or management token |
| Console status, branding and update information | This gateway for supported polls, with Antseed handling registry checks and active updates |
| Other console routes, rewards, top-ups, videos | Antseed's gateway, started on demand and stopped after two quiet minutes |
| Free inference with `--native-buyer` | Blood chooses among configured peers and serves requests over encrypted connections |
| Optional peer or service discovery | Antseed DHT transport, Blood signature verification and routing |
| Account routing, payment authorization and settlement | Antseed's own buyer |

While Antseed's gateway runs, its memory counts too. The timer starts when its last request finishes.
Only requests that reach the helper reset it. The next visit after shutdown can take a few extra seconds.
It stays up while alerts are enabled or a top-up is pending. With an OpenTelemetry endpoint set, it
answers every request unless you enable the native exporter.

### Native OpenTelemetry export

On Ubuntu, install `libcurl4-openssl-dev` before building the optional worker.
Build it with `blood --frozen build exporter.main -o build/exporter` and
pass `--otlp-exporter ./build/exporter` to the gateway. The worker uses system libcurl
for HTTP and HTTPS. Install its development headers before building. Run
`BLOOD_OTLP=build/exporter node --no-warnings tools/children.mjs ../antseed-upstream`
to compare its trace payloads against the pinned SDK using local collectors.

The gateway emits OTLP/HTTP JSON for requests it serves, using the existing observability
settings. Handed-off requests stay with the official exporter. Content capture requires
`logContent`. The gateway sends credentials to the worker through a private pipe and
rechecks configuration before enqueuing a batch for transmission. The worker does not
follow redirects. Export is best effort, with no disk spool or retries. Set the collector
URL to the final endpoint.

### Free prompt estimates

Blood answers `POST /v1/messages/count_tokens` after the usual API key, model and preset checks.
It reads the conversation once for the estimate, including system text, tool schemas, arguments
and thinking blocks. It uses the same tokenx 1.3.0 rules as Antseed. Inputs where JavaScript
serialization matters, including duplicate tool properties and floating-point arguments, go
to the buyer. Both paths are free. Neither sends the request to a seller or sets billable usage.

### Blood-rendered reports

Sign in at `/console/`, then open `/console/reports` or `/console/reports/usage` on that
same gateway. These pages use the same scoped queries as the API and render HTML directly
in Blood. They need no JavaScript, browser polling or additional sign-in.

- Requests includes model and key, time to first token, duration, token counts, status,
  USDC, search, pagination and CSV download. Logged prompts and responses stay out of the page.
- Usage shows the last day, week or 30 days by model, key, day or seller, including failures.
  Its request and CSV links carry the exact start and end times.

The regular console stays at `/console/` for authentication, account controls and other views.
If an existing session, report or deployment is unsupported, the original console takes over.
Run `node --no-warnings tools/compare.mjs ../antseed-upstream build/gateway pages` for the HTTP tests.

### Leaving the console open

The console asks for status every 30 seconds. Blood answers that poll, the five-minute branding
poll and the usual ten-minute update poll without extending the helper's idle timer. Blood serves Antseed's
unchanged web app from the installed `@antseed/gateway-console` 0.1.48. It streams the built assets
without starting the helper. Unknown installations and unsupported paths go to Antseed. The first
page load can still start the helper for sign-in and other API calls.

- `GET /console/api/status` asks the buyer for live counts and reports the gateway's spend feed,
  top-up setting and network exposure. It uses the gateway's actual listening address. Only
  organization admins and management tokens see that address and the detailed reasons.
- `GET /console/api/branding` reads the public name and logos directly from the database, including
  on the sign-in page. Saving changes still goes through Antseed.
- `GET /console/api/update` requires an organization admin or a management token. Blood reads the
  installed CLI version, Antseed's existing update result and completed installer records. When a
  registry check is due, Antseed runs it. Antseed also handles active installations, manual checks
  and any errors held in the running helper. Blood never downloads or installs an update.

For status and updates, point `--antseed` at the 0.1.295 CLI executable or its symlink. A shell
wrapper that hides the package, an unrecognized installation or settings only the CLI can resolve
from an environment file can send these reads to Antseed.

### Signed-in profiles and keys

Blood handles `GET /console/api/auth/me` for valid member and key sessions and `GET /console/api/keys`
for authorized sessions and management tokens. It reads live membership, credential labels, key hints,
limits and usage in one database snapshot. Key sessions see only their own key. Blood answers the
key-holder request log's peer lookup with the same 403 as Antseed, without fetching peer data.
Signing in, changing credentials, issuing keys and recovering sessions remain with Antseed.

### Workspace reads

For `GET /console/api/workspaces` and individual workspace detail, Blood asks the buyer for its
current identity addresses. It checks access before the call and again in a fresh snapshot afterward.
An empty display address is filled from a valid buyer response. A missing or changed address still
goes to Antseed for resolution and warnings. No signing keys are loaded by Blood.

On a buyer-only installation Blood also answers the admin seller-status check when no seller state
or event journal is present. Owners can still start the helper for alerts, operators, channels
and balances.

### Console reports

Blood can answer `GET /console/api/usage` and `GET /console/api/requests` without starting the helper.
It checks Antseed's existing session or management token, live roles and key visibility in the same
database snapshot as the report. Session reads require auth schema 2. A key session sees its key
only. Blood updates the session or token activity timestamp at most once per minute.

Usage reads combine hourly totals with the request log and ledger for partial hours. Request history
supports filters, search and pagination and never selects stored prompts or response bodies.
For members with several keys, the gateway seeks the newest matching rows per key and merges
them into a page. Usage queries aggregate complete hours in the existing rollup before combining
them with the partial hours. Both paths check permissions and read current data on each request.
Blood can read individual request details, including logged bodies, after checking the
same key scope. The list never selects those bodies. Workspace admins can view alert deliveries.
Only organization admins and management tokens can see verifier deliveries in the default workspace.
Blood streams HTTP/1.1 CSV exports one page at a time. It checks permissions again before
each page, uses the same filters and formula escaping as Antseed, and excludes logged bodies.
Antseed handles sign-in, passkeys, other access failures, Cloudflare assertions and all changes. It also handles ISO dates, unfinished rollups, partial end hours with
pruned requests, reports over 4,096 rows, and breakdowns that need the “other users” group.
Opening the console can still start the helper for other API calls.

### Concurrent model lists

Overlapping `GET /v1/models` calls can share a lookup until the buyer sends response headers.
Every caller first passes its own checks and gets a distinct gateway tag and request log entry.
Only matching keys, wallets, queries, headers and effective policies can share. The buyer's request
ID identifies the shared lookup. There is no cache after completion.

At most 24 readers can share a complete JSON list up to 2 MiB. Failed, malformed, encoded or
cookie-setting replies, and interrupted lookups, leave the other clients to make their own requests.
Single-model lookups and inference calls stay separate.

### Persistent HTTP clients

For sequential HTTP/1.1 requests, send `Connection: keep-alive`. Every request gets
fresh authentication, policy evaluation, accounting and a new tag. The gateway can
keep a matching buyer connection alongside that client. It discards the link on key
changes, malformed framing, early uploads and unsolicited data. Account switches,
the privileged helper and free-only capability checks use separate connections.
Pipelining is unsupported. A failed dispatched request is never resent automatically.

Run `node --no-warnings tools/compare.mjs ../antseed-upstream build/gateway persistent`
to check socket counts, sequential JSON and SSE, key changes, revocation and incomplete
responses.

### Read-only key pages

The optional local CLI build adds two loopback reads guarded by the gateway control secret.
Pass its built executable to `--antseed` to use them. The released CLI still works through the helper.
When running a separate buyer, use the same config and retail price settings for both processes.

- Blood reads this key's usage, limits and holds from the shared database and the requests in flight.
  The buyer supplies the wallet address and balance through `/_antseed/key-wallet`, including pending
  spend, stale status and support for `?fresh=1`. Signing and settlement stay in Antseed.
- For savings, the buyer supplies its cached retail prices through `/_antseed/key-prices`. Blood matches
  the served models, prices cached input separately and counts only requests with a retail match.
  Missing prices or no matching usage produce `{"data":null}`.

Both reads use the full helper when the buyer lacks the extension, a response fails validation,
the usage backfill is incomplete or the official exporter is enabled. A buyer reply over 1 MiB, a read
taking over 12 seconds or a savings report with more than 4,096 distinct models also uses the helper.
For a key that accepts top-ups, the helper handles status if only the CLI can resolve its facilitator
setting from an environment file. Successful local reads neither start the helper nor extend its idle timer.

### Helper logs

To see why this helper runs, look for `helper started` and `helper stopping` in the gateway's
standard error. Each start names its trigger. On shutdown, the gateway reports elapsed milliseconds
and counts by category for that run. A key lookup on an older buyer followed by a console visit could log

```text
[gateway] helper started reason=key
[gateway] helper stopping reason=idle uptime_ms=140021 key=1 console=3
```

Request categories are `console`, `key`, `rewards`, `savings`, `topup`, `video` and `otlp` (telemetry
export). Counts include requests during startup. The helper also runs for database setup. Background
counts are checks that found work, once every 30 seconds for alerts or pending top-ups and once a day
for log retention when the usage backfill is incomplete. Once rollups are ready, Blood
applies the configured retention period directly in SQLite, committing each deletion
with the same pruning watermark used by Antseed. A `+` joins tasks found together. These lines contain no URLs, query strings or
credentials.

### Local notifications

Pass `--local-alerts` to emit one JSON object per event on stderr after the
`[gateway:alert] ` prefix. This is off by default. The events are spend feed state
changes, a refusal when actual spend reaches a limit, and an insufficient-credit
reply for the workspace's own buyer identity. Temporary holds, generic HTTP 402s and
provider rate limits do not trigger balance alerts. No prompts, wallet addresses,
API secrets or webhook credentials appear in these events.

Local listeners receive each qualifying refusal. Antseed still owns the external channels,
their credentials, reminder policy and delivery retries.

### What is different

- Supported token counts can finish without contacting the buyer, even while it restarts.
- It accepts one Antseed database version, 24. It refuses a newer one, so update both together.
- If a stored routing rule can't be read, the request fails. Antseed's gateway ignores the rule.
- It listens on IPv4 only. HTTP/1.1 clients may reuse connections sequentially.
- Request-path alerts from Blood are local only. Antseed's background checks may notify external channels later.
- Open video jobs and open chats don't see each other's reserved amounts, so together they can go slightly over a cap.

## Native buyer

For free sellers, build `antseed.main` and pass the executable to the gateway with
`--native-buyer`. The [setup and test guide](docs/native-buyer.md) covers static addresses,
signed discovery, limits of protocol translation, and how to run Antseed separately for account
traffic. The standalone process cannot pay and never retries a free request on a paid route.

## Optional Node buyer build

The gateway still runs the official CLI by default. To try the native buyer operations, start with
a built Antseed 0.1.295 checkout (see Tests below), Node 24 with its headers and a C compiler.
Run these from the repository root. Set `NODE_INCLUDE_DIR` if `node_api.h` is installed elsewhere.

```sh
node tools/build-buyer.mjs ../antseed-upstream
node --no-warnings tools/buyer.mjs ../antseed-upstream
node --no-warnings --test build/buyer-cli/dist/proxy/{buyer-proxy-speed,conversation-identity,network-models,route-policy,response-quality,service-api-adapter,telemetry,video-download}.test.js
BLOOD_BUYER_CLI=build/buyer-cli/dist/cli/index.js node --no-warnings tools/whole.mjs ../antseed-upstream
```

Pass `--antseed "$PWD/build/buyer-cli/dist/cli/index.js"` to the gateway to use this copy.
Omit the flag to switch back. The build copies the CLI into `build/buyer-cli` and links to its
dependencies, so keep the checkout in place. Rebuild after changing it. The installer checks
the CLI version and expected call sites and leaves the source and installed CLI untouched.

The optional build calls Blood from the CLI through Node-API. Unsupported conversion and
routing cases use the original Antseed implementation.

- Blood validates request fields and records their positions in compact JSON. It accepts
  whitespace and fixed decimals that survive JavaScript serialization. It decodes escaped
  Unicode, including surrogate pairs, before computing rewrite offsets. Duplicate names
  after decoding and unpaired surrogates go to the official parser. It preserves the
  original body when no rewrite is needed. A different body invalidates the positions.
  Blood can derive a session key from the first genuine user turn, including Unicode text.
  Explicit session identifiers still take priority. Antseed handles ambiguous spellings,
  complex markup and noncanonical numbers.
- For text requests the optional buyer translates temperature, top-p, stop sequences and
  reasoning effort. It passes the caller's explicit reasoning preference separately to Antseed's
  response renderer, following each protocol's opt-in rules.
- Blood converts text, common image blocks, function calls and results, tool definitions and
  named schemas in all six directions between Chat Completions, Responses and Messages. The
  CLI decides whether the destination supports structured output. Antseed handles complex
  strict schemas, groups that need merging and ambiguous cache breakpoints. Chat to
  Responses also handles parallel calls and tool choices.
- Blood reads successful single-text replies and writes either JSON or an event stream.
  The adapter supplies usage and finish metadata. The Node bridge copies the original quoted
  text straight into its final positions. Errors, refusals, mixed blocks and incomplete
  answers still go through Antseed.
- Blood finds SSE boundaries and tracks text, tools, first terminal event and premature EOF
  for all six conversions. Once text is flowing, Blood translates complete runs of plain
  or escaped text in either direction between all three formats, including split reads.
  It returns the decoded text and event count for the Responses renderer's final message
  and sequence numbers. For an open tool call, Blood can also translate a run of argument
  fragments from the same slot. Antseed assigns the slots, orders parallel calls and
  handles mixed events, reasoning and endings. A change of slot or metadata that affects
  state sends the whole batch through Antseed before any of its events are delivered.
- The buyer collects uploads into one owned allocation. Blood reads routing estimates and
  stream flags, writes HTTP frames and scans split or combined incoming HTTP frames. The CLI
  owns each partial payload and grows it only as data arrives. Antseed handles mixed control
  traffic and oversized protocol frames.
- For encrypted TCP, Antseed still authenticates the peer, derives the session keys and
  binds the channel. Blood uses the pinned AWS-LC provider to seal and open records directly
  in Node-owned memory. Complete records borrow the socket read. Split records are assembled
  as data arrives. A bad length, exhausted counter or failed authentication ends the connection.
  Wallet operations, payment authorization, metering and receipts stay in Antseed.
- Blood assembles responses spanning multiple slabs into one allocation. The CLI reuses
  available tail space and writes owned response and video chunks directly to Node.
  Antseed retains control of delivery acknowledgements, cancellation and accounting.
  Run `node tools/video-bench.mjs build/stock` to isolate video writer overhead.
- For CLI telemetry, Blood
  locates usage objects in JSON and SSE, including a separate opening frame. Antseed still
  interprets the reports and calculates costs. Missing or zero counts and unsupported event
  layouts use the full response. The receipt and payment paths always use the original bytes.
- Blood scores and sorts routes, checks automatic seller pools with more than two candidates
  and aggregates model capabilities. The CLI groups offers once, handles ties, rotation,
  free-only checks and rejection reasons, and makes the final seller choice. Signing and
  payments stay entirely in Antseed.

Run `BENCH=1 node --no-warnings tools/buyer.mjs ../antseed-upstream` to compare both builds.
The test checks results before timing and alternates between implementations for 101 samples
after warmup. These local medians include Node-API overhead and exclude network and provider
time. The baseline was an unmodified Antseed 0.1.294 checkout on an Apple M4 with Node 24.15.

| Operation | Antseed, µs | Optional buyer, µs |
|---|---:|---:|
| Route and rewrite a 1 MB prompt | 4,223.67 | 160.33 |
| Route 98 KB of escaped Chinese text | 255.04 | 65.71 |
| Route 98 KB of escaped emoji | 273.25 | 48.17 |
| Route 99 KB of mostly ASCII text with 100 Unicode escapes | 803.71 | 32.29 |
| Derive session identity after routing, 1 MB first turn | 2,001.92 | 572.42 |
| Messages to Chat, 100 KB prompt | 133.46 | 14.46 |
| Messages to Chat, 100 KB reply | 316.54 | 12.75 |
| Chat reply to Responses SSE, 100 KB text | 1,488.33 | 28.88 |
| Messages to Chat, 64 text events in one batch | 100.92 | 11.79 |
| Chat to Messages, 100 KB image with tools and schema | 370.79 | 35.38 |
| Decode 64 HTTP frames together, 256 bytes each | 47.58 | 13.67 |
| Decode a 64 KiB payload in 1 KiB fragments | 146.04 | 12.75 |
| Messages to Chat, one text delta | 1.727 | 0.588 |
| Check incomplete tool arguments, 10 KB | 13.42 | 4.59 |
| Encode an HTTP request frame, 64 KiB body | 5.93 | 3.01 |
| Apply routing policy, 512 sellers | 200.92 | 62.21 |
| Find a title instruction in 96 KB of context | 210.29 | 46.13 |
| Build a ranked catalog, 24 models from 16 sellers | 724.54 | 350.71 |
| Check a Chat text event | 0.832 | 0.196 |
| Decode an HTTP response chunk, 64 KiB | 7.54 | 1.85 |
| Collect a 100 KB request in two chunks | 4.67 | 1.84 |
| Convert a fragmented 60 KB SSE event | 119.75 | 71.83 |
| Chat to Responses, 100 KB inline image | 136.88 | 21.67 |
| Chat to Responses, 65 pairs of tool calls and results | 143.13 | 89.21 |
| Read telemetry from an opening frame and 1,000 deltas | 519.83 | 10.63 |

The identity measurement starts with a parsed object for Antseed and the validated offsets
from routing for the optional build. The SSE measurement starts with a complete JSON reply.
These operations overlap and their savings cannot be added. See the
[native buyer measurements](docs/native-buyer.md#measurements) for whole-process results.

## Tests

```sh
blood test                                                    # no network needed
blood bench --hw --samples 19 antseed/proxy/route_bench.blood
blood bench --hw --samples 19 antseed/proxy/tool_bench.blood
blood bench --hw --samples 19 antseed/proxy/reasoning_bench.blood
blood bench --hw antseed/framing_bench.blood                 # direct framing versus a plain copy
blood bench --hw gateway/relay_bench.blood                   # in-memory HTTP body forwarding
node --no-warnings tools/compare.mjs ../antseed-upstream build/gateway streams  # concurrent event delivery
node --no-warnings tools/compare.mjs ../antseed-upstream build/gateway prompts  # timed uploads with byte checks
blood bench --hw gateway/scan_bench.blood                    # JSON, streams and estimates
COUNT_BENCH=1 node --no-warnings tools/whole.mjs ../antseed-upstream  # preflights and a full turn
node --no-warnings tools/compare.mjs ../antseed-upstream      # both gateways side by side
node --no-warnings tools/children.mjs ../antseed-upstream     # starting and stopping the buyer
node --no-warnings tools/whole.mjs ../antseed-upstream        # with Antseed's real buyer and a local seller
EXPECT_KEY_READS=1 node --no-warnings tools/whole.mjs ../antseed-upstream  # require the local buyer extension
EXPECT_KEY_READS=1 COMPARE_REPORT_HELPER=1 node --no-warnings tools/whole.mjs ../antseed-upstream  # repeat 20 reports through the helper
node --no-warnings tools/compare.mjs ../antseed-upstream build/gateway uploads  # memory while replies wait
node --no-warnings tools/compare.mjs ../antseed-upstream build/gateway reports  # console latency on 200,000 requests
```

`compare.mjs` sends the same requests to both gateways. It compares the answers, what reaches the
buyer, the log and the recorded payments. The buyer is a fake one, so nothing is bought, and your
`~/.antseed` is never touched. The optional `uploads` check delays all replies and checks the bytes
received by the buyer and the memory held by the gateway. The Node checks need Node 24, pnpm, and a
built copy of Antseed next to this folder.

The optional `streams` benchmark sends one uniquely numbered event per client and waits for every
client before sending the next round. It verifies order and isolation across 64, 512, 1,024 and
2,048 active streams where the process file limit permits. It reports 100 rounds after 10 warmups.
Round times include both ends of the loopback connection. RSS and CPU time are for Blood alone.
CPU time is sampled with `ps` and may be too coarse to resolve short runs on some systems.

The optional `prompts` benchmark checks the SHA-256 of each body at the buyer. It measures 31
requests after five warmups at each size, including client serialization to the wire, server work
and verification at the buyer. `COUNT_BENCH=1` uses the real buyer with a local test seller to
measure free prompt counts and a count followed by a chat, with the same sample counts.

Run `node --no-warnings tools/compare.mjs ../antseed-upstream build/gateway startup` for seven
fresh gateway visits. It measures the first and second HTML fetch and counts helper launches.
This excludes script downloads, API calls and rendering.

The optional `visit` test opens the actual console in fresh Chrome contexts for a key holder with
history, a member and an owner. It checks the first signed-in view and counts helper launches.
Use the same Playwright setup as `idle`. Set `VISIT_BASELINE=1` to measure older builds.

The optional `idle` test opens the real console in headless Chrome with a disposable owner session,
a local test buyer and a local registry. It samples gateway and helper memory for 15 minutes, checks
that all three routes keep answering, and verifies the helper exits once and stays down. It needs
Chrome and Playwright Core. To keep that dependency in the build directory, run

```sh
npm install --prefix build/console-test --no-save playwright-core
NODE_PATH="$PWD/build/console-test/node_modules" node --no-warnings tools/compare.mjs ../antseed-upstream build/gateway idle
```

The optional `reports` benchmark uses disposable database copies. It checks responses against
Antseed and reports median and p90 loopback times in milliseconds, alongside plain SQLite reads.
Set `REPORT_BASELINE` to a second gateway binary to alternate the two builds on identical data.
For a larger run with SQLite planner statistics, use
`REPORT_ROWS=1000000 REPORT_ROUNDS=15 REPORT_ANALYZE=1` before the command.

```sh
git clone https://github.com/Antseed/antseed ../antseed-upstream
cd ../antseed-upstream
git checkout 7e8ef2502
pnpm install --frozen-lockfile --filter "@antseed/cli..."
pnpm --filter "@antseed/cli..." run build
```

The `vectors_tests.blood` files hold answers produced by the official code, and `blood test` compares
against them. `tools/gateway-vectors.mjs` and `tools/vectors.mjs` make them again.

## Also here: asking a seller directly

The native executable also has a one-shot command to ask a free seller directly. It uses
the same encrypted link as the persistent buyer.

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
