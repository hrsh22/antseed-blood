# Native buyer

The Blood buyer can serve explicitly selected free sellers without keeping a Node buyer
running. It uses a temporary identity and cannot authorize payments. The default gateway
command still starts Antseed's own account buyer.

## Choose a mode

| Gateway options | How requests are handled |
| --- | --- |
| No buyer flags | Antseed handles the buyer role, including accounts. |
| `--native-buyer FILE` | The gateway starts Blood for free inference and model listings. No account buyer runs. |
| `--native-buyer FILE --with-account-buyer PORT` | Blood handles free-only policies and zero-spend keys. Antseed handles other keys and account operations on the separate port. Both processes stay resident. |

A failure on the native path never triggers a retry through the account buyer. Only a
connection that failed **before dispatch** may be replaced by another eligible free peer.
A provider rate limit is returned to the client with its retry header when present.

## Try the isolated test

Use Blood 0.0.30, Node 24 and a built Antseed 0.1.295 checkout as described in the
[project test instructions](../README.md#tests). From the repository root, run

```sh
mkdir -p build
blood --frozen build antseed.main -o build/antseed
blood --frozen build gateway.main -o build/gateway
node --no-warnings tools/native-buyer.mjs ../antseed-upstream
BLOOD_NATIVE_BUYER=build/antseed node --no-warnings tools/whole.mjs ../antseed-upstream
```

These programs use temporary homes, isolated sellers, random loopback ports and a fake model.
The second test also exercises the gateway's API keys, spending limits, reports and crash
recovery. To exercise the account boundary against the same local fixture, run

```sh
BLOOD_NATIVE_BUYER=build/antseed BLOOD_ACCOUNT_BUYER=1 \
  node --no-warnings tools/whole.mjs ../antseed-upstream
```

The test stops the two buyers independently. A free-only request must fail while Blood is
unavailable, even if the account buyer can serve the same model. After building the discovery
helper below, add `BLOOD_DISCOVERY=build/resolve-peers.mjs` to the same command to test
a seller advertising both a free and a priced service. Only the account route can reach the
priced service. The seller uses a fake model and collects no money. These tests cover routing
and payment refusal, without authorizing a payment or exercising live settlement.

## Configure a seller

Add `nativeSellers` under the existing `buyer` object in a test gateway configuration. Replace
the example address, peer id and model with the values printed by
`node tools/seller.mjs ../antseed-upstream` in a separate terminal.

```json
{
  "buyer": {
    "nativeSellers": [
      {
        "address": "127.0.0.1:PORT",
        "peerId": "<40 hexadecimal digits>",
        "services": [
          { "model": "echo-1", "protocol": "openai-chat-completions" }
        ]
      }
    ]
  }
}
```

Each fixed address is an explicit operator choice. A model listing describes configured
offers and does not prove a seller is online. The encrypted handshake authenticates the
specified peer before any prompt leaves the buyer. The buyer rejects a request for payment
even if the configuration describes that route as free.

With a test data directory that already contains an Antseed gateway key, start the gateway
using available local ports. Here the public client uses port 18379 and the buyer binds
only to loopback on 18378.

```sh
./build/gateway --native-buyer ./build/antseed --config "$CONFIG" \
  --data-dir "$DATA" --port 18379 --buyer-port 18378
```

Only add `--with-account-buyer 18380` to enable the separate Antseed account route.
Ordinary keys in this mode can spend according to their Antseed settings. Use a zero-spend
key or a free-only routing policy to select Blood. The native process does not implement
named wallet identities, account balances, settlement, top-ups or video jobs.

The gateway authenticates loopback calls with its existing control secret. A standalone
`./build/antseed buyer start --config "$CONFIG" --data-dir "$DATA" --port 18378`
requires that secret in `$DATA/gateway/buyer-control.secret` or
`ANTSEED_GATEWAY_CONTROL_SECRET`. The gateway passes the native child a restricted
environment. The child still reads the specified configuration and data directory.

## Optional signed discovery

Use `"address": "discover"` in place of an address while retaining the peer id and
service list. Supply `network.bootstrapNodes` as an array of `host:port` strings.
For isolated tests, `network.allowPrivateIPs: true` requires loopback bootstrap hosts
and permits only loopback metadata lookups. Build the helper with

```sh
node tools/build-discovery.mjs ../antseed-upstream
BLOOD_NATIVE_BUYER=build/antseed BLOOD_DISCOVERY=build/resolve-peers.mjs \
  node --no-warnings tools/whole.mjs ../antseed-upstream
```

Pass `--native-discovery ./build/resolve-peers.mjs` to the gateway. The helper uses the
pinned Antseed SDK for DHT lookups, schema checks, freshness and metadata encoding.
The helper sends public signing bytes to `build/antseed verify-metadata`, which verifies
the peer identity using the Antseed data domain and both SDK ordering conventions. It
receives only the bootstrap settings and peer ids. The native buyer intersects verified
zero-price offers with configured models and protocols. Unknown prices, conflicting
paid terms, alternate billing models and failing services are excluded. With pins alone, the first lookup finishes before the listener opens. An empty, valid result leaves those models unavailable until
a signed offer appears. Keep the Node executable, checkout and project files in place.

The buyer refreshes its pins in the background every five minutes, matching Antseed's
announcement interval. Send SIGHUP to the native buyer process for an immediate lookup.
The helper and its verification process exit after each lookup. Signed offers expire on the SDK's freshness schedule
even if a refresh fails. A withdrawn service stops accepting new requests when the buyer
applies the new snapshot. Active streams finish on their original connection. The status
endpoint reports `discoveryGeneration` for each snapshot the buyer has applied.

### Discover unpinned free sellers

To allow prompts to reach previously unknown sellers, explicitly list model and protocol
pairs in `buyer.nativeNetworkServices`. This works with or without `nativeSellers`.

```json
{
  "buyer": {
    "nativeNetworkServices": [{"model": "example-model", "protocol": "openai-chat-completions"}]
  }
}
```

Supply the same bootstrap settings and helper as above. Blood opens the listener and
serves static pins immediately. The helper looks up the wildcard and all subnet topics
in the background. A newly discovered model is unavailable until a verified snapshot
arrives. Explicit sellers always retain their configured restrictions. A signature
identifies a seller and does not establish trust. Keep sensitive prompts pinned to
trusted sellers. Existing configurations never subscribe to public offers implicitly.
Changing pins or subscriptions requires restarting the buyer.

Run the isolated network test with `BLOOD_NETWORK_SERVICES=1` added to the command
above. It includes a signed withdrawal during a live stream and a later restoration.

## Protocol and failure handling

- Same-protocol inference preserves the request and response payloads, including tools
  and media. Peer prefixes and service aliases are normalized before dispatch. Gateway
  credentials, cookies and routing headers are excluded from seller requests.
- Supported text protocols are `openai-chat-completions`, `anthropic-messages` and
  `openai-responses`. The buyer prefers a matching protocol at the same policy rank.
  All six directions accept text requests with temperature, top-p and stop sequences.
  They translate JSON and fragmented streams,
  including text followed by parallel function calls. Text streams immediately. The
  buyer validates the full group of tool arguments before emitting any call.
  Reasoning from Chat and Messages stays separate and requires the caller's
  explicit opt-in. Encrypted chat fragments, redacted blocks, provider signatures
  and opaque Responses state are omitted during translation. Converted reasoning
  uses Antseed's model-specific history tags. Use a matching protocol for provider-specific
  blocks, signed history, or unsupported request types. Unsupported translations
  fail or end an in-progress stream without a successful terminal event.
- `openai-images` supports generations and multipart edits. `openai-audio-speech`
  supports binary speech responses. Use a matching protocol for these requests.
- Routing applies model restrictions, peer allowlists, blocklists, pins and strict routes.
  A static peer id cannot establish trust, third-party verification or TEE attestation.
  A requirement without proof excludes the peer. The free-only capability probe and its
  request use one authenticated socket.
- Each peer has one multiplexed encrypted link. Uploads advance with socket readiness.
  A blocked downstream can pause reads for other streams on the same seller connection.
  Other connections remain runnable. Cancellation targets a request id. A second stop
  signal interrupts draining.
- Authenticated `/_antseed/status` reports connected peers, links opened, active requests,
  completions, cancellations and failures. `/_antseed/route-preview?model=NAME` lists
  configured candidates under the supplied policy. Neither endpoint reports a balance.

## Measurements

On an Apple M4, three runs per mode used the same Blood gateway, loopback seller and
100 KB chat, with 31 timed samples per run after warm-up. The table reports medians of
run-level measurements. Resident memory was sampled after a burst of 60 requests.
The test client and seller were excluded. No account helper was resident at sampling.

| Local free workload | Antseed buyer | Native buyer |
| --- | ---: | ---: |
| Buyer RSS | 168 MiB | 5 MiB |
| Gateway plus buyer RSS | 176 MiB | 13 MiB |
| Token preflight plus chat, p50 | 6.977 ms | 2.700 ms |
| Token preflight plus chat, p95 | 8.058 ms | 4.022 ms |

The difference was 163 MiB for this free workload. The samples do not measure peak
allocations. Running both buyers preserves the cost of Antseed's account process.
The fixture measures local protocol work and excludes remote inference time.

```sh
FREE_BENCH=1 COUNT_BENCH=1 node --no-warnings tools/whole.mjs ../antseed-upstream
BLOOD_NATIVE_BUYER=build/antseed COUNT_BENCH=1 node --no-warnings tools/whole.mjs ../antseed-upstream
UPLOAD_BENCH=1 node --no-warnings tools/native-buyer.mjs ../antseed-upstream
blood --frozen bench --hw antseed/framing_bench.blood
```

The last benchmark isolates construction of the plaintext envelope before encryption.
For a 100,000-byte body, the median of three runs was 6,463 cycles for direct framing,
17,231 for separate buffers and 6,411 for one plain copy. Direct framing took 1.466 µs,
about 68 GB/s of payload on this in-memory benchmark. Socket, encryption and seller costs
are separate.

## Measuring parallel tool calls

`blood --frozen bench --hw --samples 19 antseed/proxy/tool_bench.blood` times
assembly after SSE parsing and before rendering. It opens the calls, appends
32 interleaved fragments to each one, then closes each argument object.
Dense indexes address the tool vector directly. Sparse indexes use a map so
a single large wire index cannot force a large allocation.

For 512 calls on an Apple M4, the previous linear scans used about 6.04 million
cycles. The indexed version used about 170,000 cycles for consecutive indexes
and 412,000 for sparse indexes. Those are about 10 and 24 cycles per fragment
including open and close. They exclude transport, JSON parsing and rendering.
