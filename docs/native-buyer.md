# Native buyer design

The optional build still runs Node. The next experiment is a Blood process that can serve
a known free seller without keeping a second full buyer resident. This is a proposal.
The gateway continues to start Antseed by default.

## First runnable slice

1. Use an explicit local test configuration with one fixed seller and model. Start the
   native buyer through the gateway's existing child lifecycle. Match the health and model
   responses the gateway consumes, then implement one streaming chat request.
2. Reuse the request readers under `buyer/` with a native output sink. The current Node-API
   sink borrows bytes for one synchronous call. A native writer must own the request and
   any pending output across socket writes. Discard field positions on body replacement.
3. Adapt the free-only `antseed ask` path to a long-lived connection. Keep socket I/O outside
   `antseed.link`. Drive `feed`, `next` and `tick` from readiness events. Preserve per-request
   IDs through cancellation, late frames and reconnects. Release a request once, on its
   terminal event or disconnect. A blocked downstream must leave other clients runnable.
4. Use a throwaway test identity and the loopback fixture from `tools/seller.mjs`. Refuse
   any request for authorization, a paid route or a change of seller. Stop on failed
   verification. Never attempt another dispatch after an ambiguous send.

## Keep the financial boundary in Antseed

For a normal account, Antseed retains credentials, peer discovery, final seller choice,
price checks, session authorization, encrypted transport, usage verification, receipts,
settlement and retries. The free-only experiment cannot make these decisions. Keep the
existing buyer for account traffic until Antseed exposes a supported delegation interface.

A future local interface could take the unmodified request and return an opaque request
handle, ordered response frames and one terminal result. Restrict the channel to the
supervising account. Bind each handle to its connection, propagate cancellation once and
reject stale handles after reconnect. Antseed must retain the original billable bytes.
Blood may translate the response for the client after that boundary. Private keys and
payment authorizations never cross it. If the helper exits during dispatch, surface the
interruption. Replaying a possibly accepted prompt could generate a second charge.

## Decide from measurements

Use the same fake model, content, concurrency and machine for all runs. Compare the
official buyer, the optional Node build and the free-only process. Record cold startup,
idle and peak resident memory for the **whole process tree**, CPU per completed turn,
first-byte and last-byte latency, and bytes copied per request. Include any helper and
report free and account modes separately. A smaller gateway alone proves little about
total memory.

Before enabling a route, compare headers, response bytes, logs, cancellation and terminal
outcomes against Antseed. Exercise fragmented packets, mixed control frames, seller
disconnects, slow readers, shutdown and restart with concurrent requests. The existing
`tools/buyer.mjs`, `tools/children.mjs` and `tools/whole.mjs` provide fixtures for these
checks. Keep the existing launch path if a helper duplicates the resident Node buyer or
if the extra process adds latency without a measured resource benefit.
