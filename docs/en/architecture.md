# Architecture

[简体中文](../zh-CN/architecture.md)

`openclaw-weixin` adapts the Weixin HTTP/CDN protocol to the OpenClaw channel
runtime. The plugin owns login, account state, long polling, message conversion,
and outbound media transfer. OpenClaw owns routing, sessions, command
authorization, reply generation, hooks, and the unified media store.

The wire-level endpoint and message shapes are documented in the
[backend API protocol](./backend-api.md).

## Component map

| Component | Responsibility |
| --- | --- |
| `index.ts` | Skip CLI metadata registration; otherwise validate host compatibility and register the channel |
| `src/channel.ts` | Implement the OpenClaw channel contract and account lifecycle |
| `src/auth/` | QR login, account persistence, ID compatibility, and pairing |
| `src/api/` | Build authenticated backend requests and classify failures |
| `src/monitor/monitor.ts` | Poll updates, persist cursors, and schedule inbound work |
| `src/messaging/process-message.ts` | Authorize, route, prepare context/media, and deliver one inbound message |
| `src/messaging/inbound-turn.ts` | Select the public host dispatch contract and adapt hook/lifecycle ownership |
| `src/messaging/send*.ts` | Convert outbound text/media to backend message items |
| `src/cdn/`, `src/media/` | Encrypt, upload, download, decrypt, and transcode media |
| `src/storage/` | Resolve state paths and persist the polling cursor |

## Plugin and account lifecycle

```mermaid
flowchart TD
  A[index.ts register] --> N{CLI metadata?}
  N -->|yes| O[Return without runtime access or channel registration]
  N -->|no| B[Check OpenClaw host version]
  B --> C[Register weixinPlugin]
  C --> D{Operation}
  D -->|login| E[Start QR session]
  E --> F[Wait for confirmation]
  F --> G[Persist account and pairing state]
  G --> H[Trigger channel reload]
  D -->|start account| I[Restore context tokens]
  I --> J[Notify backend start]
  J --> K[Run monitor loop]
  D -->|stop or reload| L[Abort active poll]
  L --> M[Notify backend stop]
```

The plugin/channel ID and state layout are compatibility surfaces. A successful
login may replace stale account records for the same Weixin user, but it must not
silently merge unrelated accounts.

## Inbound flow

```mermaid
sequenceDiagram
  participant Backend as Weixin backend
  participant Monitor as monitorWeixinProvider
  participant Processor as processOneMessage
  participant Runtime as OpenClaw channel runtime

  Monitor->>Backend: getUpdates(cursor, abort signal)
  Backend-->>Monitor: messages + next cursor
  Monitor->>Monitor: persist cursor and account-scoped context token
  Monitor->>Processor: schedule message
  Processor->>Runtime: authorize sender
  opt Sender admitted
  Processor->>Processor: handle local slash command if present
  opt Not handled locally
  Processor->>Runtime: resolve agent route
  Processor->>Processor: download media if present
  Processor->>Runtime: build public inbound context and dispatch turn
  Runtime->>Runtime: record session and manage reply dispatcher
  Runtime-->>Processor: text, media, and item lifecycle events
  end
  end
```

Ordinary messages are serialized until OpenClaw accepts the turn, after which
polling can admit the next message. Plugin approval commands use a separate lane
so an active ordinary turn cannot block approval.

`inbound-turn.ts` uses `inbound.buildContext` and selects `inbound.dispatch`, or
the public legacy `inbound.dispatchReply` only when `dispatch` is absent. Both
delegate session recording and dispatcher cleanup to the host; errors never
trigger a retry through the other contract. The OpenClaw 2026.6.1 minimum and
account-scoped state remain unchanged. Hosts before 2026.10.1 still authorize
direct messages through the legacy command-auth helpers. OpenClaw 2026.10.1 and
later removed that subpath, so those hosts use `resolveChannelMessageIngress`
and the same drop decision. Command detection uses the host helpers, including
inline commands and abort triggers. The account's saved owner is the fallback
when the pairing list is empty; if neither exists, inbound messages are denied.
Deferred replies retain their progress sender until the host's completion
callback, not merely the initial dispatch return.

## Outbound flow

```mermaid
flowchart LR
  A[OpenClaw outbound request] --> F[Host message_sending hook]
  F -->|cancelled| G[Return without adapter or backend send]
  F -->|continue| B{Account ID supplied?}
  B -->|yes| C[Resolve configured account]
  B -->|no| D[Use the only enabled account or match by context token]
  D --> C
  C --> E[Check active session]
  E --> H{Text or media?}
  H -->|text| I[Filter markdown and call sendMessage]
  H -->|media| J[Download if remote]
  J --> K[Encrypt and upload to CDN]
  K --> L[Build media message item]
  I --> M[Host message_sent observation]
  L --> M
```

Modern inbound and direct outbound sends use host-owned hooks. Legacy inbound
and independent debug sends retain local hooks; the legacy identity
`beforeDeliver` disables the SDK's duplicate text modifier. Raw delivery returns
existing client message IDs and never re-enters another hook-owning send path.

Outbound token lookup uses the primary account's cache first and reads that
account's persisted tokens on a miss (falling back to a legacy raw-ID snapshot
on `ENOENT`), even if the gateway has not started.
On-demand reads do not populate the gateway cache, so later sends see refreshed
snapshots. Automatic selection considers only enabled accounts. With multiple
enabled accounts, exactly one must match and every candidate must be checked.
An absent token file is a non-match; an unreadable or malformed file prevents
automatic selection. Gateway startup skips malformed entries so it can retain
valid tokens. Snapshots are replaced atomically. If a write fails, a hot reload
keeps the updated token in memory instead of restoring its older value from disk.
A process that cannot remove a stale account's token file will not read that
snapshot or treat it as a non-match. Both automatic and explicit outbound sends require a readable alias map if one
exists. Automatic selection also checks cleanup plans for accounts not yet
indexed, and stops if a plan is unresolved or an enabled candidate is awaiting
removal. Explicit outbound sends require a registered primary (directly or via
alias) and reject primaries targeted by a pending cleanup plan while allowing
unrelated accounts. The shared legacy bot token is only used for a single
registered primary. Media sends require a recipient token before downloading or
uploading, and re-verify primary admission, session state, unchanged
credentials, and the recipient token after remote download, after CDN upload,
and before each caption or attachment request. A confirmed login records its
alias and stale-account targets in the primary credential file
(`pendingStaleAccountCleanup`) before reading shared state to replan or
publishing the index, preserving a saved owner and unfinished targets when a
retry omits `ilink_user_id` and keeping targets until alias validation and
binding succeed. Stale cleanup carries forward unfinished targets recorded on a
stale primary before deleting it, and safely removes retained files of bound
aliases before unbinding them. A subsequent login can recover the primary
even if it is not indexed yet, and replay partial cleanup without guessing
between pending accounts. The optional recovery record is cleared only after
publishing the primary and removing the stale state; older credential writers
discard unknown fields on downgrade, which loses unfinished recovery work.

## Persistent state

Paths are relative to the OpenClaw state directory unless an existing framework
override applies.

| Path | Contents |
| --- | --- |
| `openclaw-weixin/accounts.json` | Registered primary bot-hash account IDs (monitors) |
| `openclaw-weixin/account-aliases.json` | Optional 1:1 `alias → hash` map for bindings / outbound |
| `openclaw-weixin/accounts/<accountId>.json` | Token, backend URL, save time, linked user ID, and optional confirmed-login recovery record |
| `openclaw-weixin/accounts/<accountId>.sync.json` | `getUpdates` cursor |
| `openclaw-weixin/accounts/<accountId>.context-tokens.json` | Recipient context tokens for that account |
| `openclaw-weixin/replay-dedupe/<accountId>.json` | Inbound getUpdates replay tombstones (24h; newer hosts may map the path to SQLite) |
| `credentials/openclaw-weixin-<accountId>-allowFrom.json` | Framework pairing allow-list |
| `openclaw.json` | Channel configuration and account overrides |

Loaders retain fallbacks for legacy raw IDs, a legacy single-account credential
file, and older sync-buffer paths. Changes to these fallbacks require migration
tests.

## Failure and privacy boundaries

- Backend HTTP errors are surfaced with actionable context but without raw
  authorization or context tokens.
- A stale token pauses all requests for that account before polling resumes.
- Long polls receive the gateway abort signal so stop/reload does not wait for a
  server timeout.
- Media logs must redact URLs and encrypted query parameters.
- CDN and outbound remote downloads use the host's guarded fetch and bounded
  response reader before buffering media, with a deadline covering headers and body.
- Tests and examples use synthetic IDs such as `account-1` and `user-1`.

## Test seams

- API tests replace `fetch` and assert request/response boundaries.
- Monitor tests mock polling, cursor persistence, context storage, and message
  processing.
- Message-processing tests use a minimal typed channel-runtime fake.
- Account and storage tests point `OPENCLAW_STATE_DIR` to isolated temporary
  directories.
- Shared builders live under `test/helpers/`; test-only files must not be emitted
  into `dist/`.
