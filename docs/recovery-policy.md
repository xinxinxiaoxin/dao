# dao recovery policy

dao runs inside Magpie as a provider plugin. Codex sends a request to Magpie, the dao middleware associates host retries with that request, and dao's provider sends it to the configured QianDao URL. No separate gateway process is required.

## One response, one delivery

Stable mode (default) buffers the entire upstream response. Streaming mode sends answer text incrementally for successful SSE replies to streaming Responses requests. Both modes buffer tool batches, progress-only replies and unrecognized event sequences for validation. Recovery can discard unsuccessful attempts up to the first delivery. Once a text delta has been sent, a missing completion or incomplete tool batch results in a visible failure without replay. Explicit terminal errors and `response.incomplete` keep their meaning. The retry limits below apply before delivery.

A successful tool call is delivered once. Codex executes it and sends its result in a new request with its own budget. Assistant `phase`, tool names, call IDs, arguments, outputs, reasoning data and Fast selection are preserved.

A completed Responses result must contain something the client can use: an answer, refusal, or tool/output item. For SSE, that output must be delivered in `response.output_item.done` before the terminal event; a tool present only in `response.completed.response.output` is insufficient for Codex. This check also applies when the aggregate `output` field is omitted or null. Non-streaming JSON is checked through its output array. Empty completed output, reasoning-only output, or only `phase: "commentary"` without a tool call is retried before delivery. A valid `final_answer`, an unphased text answer, an explicit refusal, or `response.incomplete` keeps its upstream meaning. dao does not guess from the wording whether a valid final answer has finished the user's task.

Restoring a Codex request retains its original `reasoning.context` and `reasoning.summary`. Only the selected effort is overlaid from Magpie's reasoning settings; the converted reasoning object does not replace the original one.

The end-of-stream marker `[DONE]` does not replace a Responses completion. A service failure event, an invalid JSON body or a chat response without usable output can be retried before delivery. Numeric error codes embedded in a response use the same retry rules as HTTP status codes. A redirect is returned without following it; an explicit incomplete answer is forwarded without replay. Neither counts as a recovery in the error history. Compact and input-token responses are JSON operations, not chat answers.

When a terminal error arrives, dao discards any buffered text and tool events and forwards the error. Text that was already displayed stays visible. The response ID and error details remain available, but a host callback cannot replay a tool from that failed attempt. Overlapping callbacks for one request also receive a successful tool batch only once. Explicit incomplete responses keep their valid events without retransmitting malformed data. A redirect with an HTML body remains a redirect. An HTML 429 still uses the rate-limit schedule.

## Limits and delays

| Case | Handling |
| --- | --- |
| HTTP 429 or recognized rate/concurrency-limit error | Up to 7 total attempts, including the first; waits of 3, 6, 10, 20, 40 and 60 seconds |
| Retryable 408, 425, 500, 502, 503, 504, 522 or 524; connection failure; incomplete stream; empty response; closed-site HTML; completed output without a deliverable | Same 7-attempt budget; waits of 0.75, 1.5, 3, 3, 3 and 3 seconds |
| First valid `Retry-After` over 30 seconds within a request | Schedule one retry after 30 seconds, if another attempt and sufficient admission time remain |
| Subsequent `Retry-After`, or values at most 30 seconds | Use the greater of the current upstream delay and the original backoff; do not repeat the 30-second exception |
| Clear authentication, permission, model, parameter, balance/quota or context-length refusal | Return the terminal error without repeating the same request |
| Explicit rejection of Priority | Preserve the error; never silently retry as Standard |
| Client cancellation or disconnection | Stop its queue, backoff and active upstream request |

New attempts may start only within 300 seconds of the request entering dao. An already-started upstream attempt has a 900-second timeout. Queueing and waiting consume the admission window. Thus 300 seconds is not an unconditional total response timeout. The rate-limit delays total 139 seconds, before queueing and execution time. Concurrency and cooldown are shared across models, accounts and overlapping plugin hosts; queueing and backoff do not occupy execution slots. The default concurrency is 5 and the user may change it live.

The scheduler checks eligibility under its shared lock and the relay checks the deadline again before sending. Waiting for a slot and reading the settings page use read-only snapshots. A planned retry that expires or is cancelled before sending is marked as skipped; its original planned wait remains visible.

The 30-second exception applies once to the first long `Retry-After`, even if that header first appears after earlier attempts. For example, `Retry-After: 120` waits 30 seconds once; if the next response says `Retry-After: 90`, it waits 90 seconds. Both seconds and HTTP-date headers are supported. A missing header does not reset the exception. Shared cooldowns can delay the retry longer, and neither the attempt cap nor the 300-second admission window is extended.

## Original gateway baseline

The baseline is [QianDao commit 4119d78](https://github.com/xinxinxiaoxin/qiandao/tree/4119d7891fe4af0b978d1a238041e91f072c6b02), checked against the upstream repository on 2026-11-26. Complete-response buffering, seven attempts, both delay schedules, the 300-second admission window, the 900-second attempt timeout, shared cooldown/concurrency, and unchanged request replay follow that implementation. The one-time 30-second rule is the owner's local policy supplied on 2026-11-26.

dao also preserves the agreed Responses terminal errors and recovers completed responses without deliverable output. Its request markers bound repeated Magpie callbacks, and its shared scheduler covers overlapping plugin hosts. These integration rules supplement the original recovery loop.

Repeated host calls carrying the same middleware marker share the attempt budget and final result. They cannot start another seven attempts. A call without that marker is sent at most once. A client reconnect or manual resend is a new request and has a new budget.

## Magpie boundary

dao disables extra patience waiting and rate-limit rests for its own provider. Magpie still hosts the plugin, resolves models, handles protocol transport and can inspect the final error. Its provider-plugin interface does not offer the API-key provider's complete pass-errors bypass. dao therefore limits actual upstream sends even if the host invokes it again; it does not claim that every host behavior is disabled.

If retries cannot recover within the limits, dao returns an explicit failure. It cannot guarantee that every failure disappears, cannot keep working after the client cancels, and cannot correct a model that intentionally marks a premature statement as a valid final answer without guessing at its intent.

## Verification

The latest 100 upstream attempt records are retained in `qiandao-gateway/scheduler.json`, under the existing cross-host lock. Each record identifies the running version, request, start and end times, and attempt number, with HTTP status, numeric error code, completion event, response ID and output item types when available. The settings page uses this sample to show the error rate and failures hidden by successful retries. It reports the earliest eligible wait at the error and, once the successor is recorded, the elapsed time from that error to the next send. It excludes client cancellations and only labels a failure recovered when the same request later succeeds. The log contains no raw error messages, prompts, answers, reasoning text, tool arguments or credentials.

Client tool discovery is a normal handoff, not a retry. The native route preserves Codex tool declarations apart from the [three collaboration tools](../README.md#request-handling); if Magpie takes over web search, the provider uses Magpie's prepared request instead. dao does not translate tool responses. A hosted search record by itself is neither an answer nor a client action. If a streamed completion lists multiple client calls but omits a matching item event for one of them, dao recovers the whole batch before any tool reaches Codex.

`QIANDAO_OMITTED_OUTPUT=1` and `QIANDAO_AGGREGATE_ONLY=1`, together with `QIANDAO_CODEX_LOOP=1`, test reasoning-only completion without an aggregate and a tool call present only in the aggregate. Both cases must be recovered before Codex stops; both tool results and the final answer must reach the client. `QIANDAO_PATH_COMPARE=1` compares ordinary function calls and custom tool calls through Magpie plus the original gateway and Magpie plus dao.

The real Codex CLI is exercised against an isolated Magpie host and a local upstream. The upstream returns a first tool call, then an empty completed response after the tool result, then a second tool call and a final answer. dao must hide the empty response, resend identical tool history once, and let Codex finish both calls. Use `QIANDAO_CODEX_LOOP=1` with `tests/magpie-host.mjs`; set `CODEX_TEST_BIN` to the installed Codex executable when its location differs.

A separate live QianDao check on 2026-11-26 completed two JavaScript computation calls and a final answer through the installed Magpie and dao. The reported stalled conversation's Codex logs showed no output item after its last tool result, then `needs_follow_up=false`; the original upstream response body was not retained, so that historical response cannot be reconstructed byte for byte. The isolated test reproduces this exact client-visible stop and verifies recovery. Another reported turn carried `phase: "final_answer"` on its short progress-like text; no wording-based retry is applied to that case.
