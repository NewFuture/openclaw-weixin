# Detailed Guide

[Back to overview](https://openclaw-weixin.newfuture.cc/en/) |
[简体中文](https://openclaw-weixin.newfuture.cc/guide.html)

## Installation Details

This is a community-maintained distribution of the Tencent upstream project;
Tencent's official npm package is `@tencent-weixin/openclaw-weixin`. The community
package names and registries differ, but they keep the `openclaw-weixin` plugin,
channel, and state ID. Choose one community source; the
[install commands](https://openclaw-weixin.newfuture.cc/en/#connect-wechat)
preserve the existing `channels.openclaw-weixin`,
`plugins.entries.openclaw-weixin`, and `~/.openclaw/openclaw-weixin/` state
paths.

If the community plugin was installed with one of the ClawHub or npm commands
below, run `openclaw plugins update openclaw-weixin`. For a first installation,
replacing Tencent's official package, or a plugin installed from another source,
run the matching installation command without uninstalling first. Agent-run npm
installations and any replacement installation add `--force`. Configuration and
login state are preserved.

### Limitations

- Install either community package through the OpenClaw CLI. Do not use plain
  `npm install`, and do not install both the npm and ClawHub variants.
  OpenClaw's Control UI does not install arbitrary npm, git, or local-path
  plugin sources.
- In Nix mode (`OPENCLAW_NIX_MODE=1`), plugin install, update, uninstall,
  enable, and disable commands are intentionally disabled. Add the package and
  config to the Nix source, then rebuild instead.
- OpenClaw installs plugin dependencies with lifecycle scripts disabled. This
  package therefore ships its compiled `dist/index.js` runtime and does not
  build on the user's machine.

## Custom BotAgent (optional)

Every authenticated post-login request to the WeChat backend carries a
self-declared `bot_agent` identifier — analogous to an HTTP `User-Agent` — used
for log attribution and monitoring aggregation. The default is `OpenClaw`.
Declaring your own app name makes it much easier to trace your traffic in
backend logs.

Use either of the following equivalent methods.

Run:

```bash
openclaw config set channels.openclaw-weixin.botAgent MyBot/1.2.0
```

Or edit `openclaw.json` directly:

```json
{
  "channels": {
    "openclaw-weixin": {
      "botAgent": "MyBot/1.2.0"
    }
  }
}
```

**Format** (UA-style):

- One or more `Name/Version` tokens, space-separated
- Each token may optionally be followed by ` (comment)`
- ASCII only; total length ≤ 256 bytes
- Invalid tokens are silently dropped during sanitization; falls back to
  `OpenClaw` if nothing valid remains

Examples that pass through unchanged:

- `MyBot/1.2.0`
- `MyBot/1.2.0 (region=cn;env=prod)`
- `MyBot/1.2.0 LangChain/0.3.5`
- `MyBot/1.2.0-rc.1+build.5`

**Note**: `bot_agent` is for observability only — it is not used for
authentication or routing. All registered agents on this plugin instance
currently share the same `botAgent` declaration; per-agent overrides may be
added in a future version if needed.

## Tool-call progress messages (optional)

`replyProgressMessages` defaults to `true`. While the model calls tools, the
plugin sends structured `TOOL_CALL_START` and `TOOL_CALL_RESULT` progress
messages. To suppress these extra messages, use either of the following
equivalent methods.

Run:

```bash
openclaw config set channels.openclaw-weixin.replyProgressMessages false
```

Or edit `openclaw.json` directly:

```json
{
  "channels": {
    "openclaw-weixin": {
      "replyProgressMessages": false
    }
  }
}
```

Setting it to `false` suppresses only tool-call progress messages. It does not
disable the final reply or ordinary text and media messages.

## Block replies

By default, the plugin sends completed text blocks produced between multi-step
tool calls in order, followed by the final reply. Block replies are not token
streaming; OpenClaw may combine short blocks according to the channel coalescing
policy. Tool-call progress messages remain controlled separately by
`replyProgressMessages`.

To send only the final reply, disable block replies using either of the
following equivalent methods.

Run:

```bash
openclaw config set channels.openclaw-weixin.blockStreaming false
```

Or edit `openclaw.json` directly:

```json
{
  "channels": {
    "openclaw-weixin": {
      "blockStreaming": false
    }
  }
}
```

To override the channel setting for one account, replace `account-1` with the
target account's stable alias or account ID, then run:

```bash
openclaw config set channels.openclaw-weixin.accounts.account-1.blockStreaming false
```

Or configure the account in `openclaw.json`:

```json
{
  "channels": {
    "openclaw-weixin": {
      "accounts": {
        "account-1": {
          "blockStreaming": false
        }
      }
    }
  }
}
```

## Proactive and scheduled sends

The WeChat backend requires every outbound message to carry an account-scoped
context token issued by an inbound message from that recipient. The plugin
stores the token under the receiving account.

- If the recipient has not messaged the bot or the token is missing, the plugin
  refuses delivery instead of returning a local success result.
- A stored token can still become stale. If a send fails after a long idle
  period, ask the recipient to message the corresponding bot once to refresh
  the token, then retry.
- Scheduled jobs in multi-account deployments should explicitly set both
  `delivery.to` and `delivery.accountId`. Without `accountId`, delivery proceeds
  only when account-scoped context selects exactly one account; missing or
  ambiguous context fails.

Context tokens are sensitive: never copy them between accounts, put them in job
configuration, or share their state files.

## Outbound voice (voice bubbles): actual behavior

Outbound media is routed by file MIME type:

- `video/*` → video message
- `image/*` → image message
- every other type, including `audio/*` → **file attachment**

So sending audio today produces a downloadable, playable file attachment — not the
native green WeChat voice bubble.

The wire protocol does define `UploadMediaType.VOICE = 4` and
`MessageItemType.VOICE = 3`, but this plugin exposes no public `sendVoice` helper
and the SDK implements no outbound voice path. Calling the backend directly —
uploading with `media_type=4` and sending a `type=3` `voice_item` — returns
success with a `message_id`, yet the WeChat client usually renders **no bubble at
all**. The reproduction only shows that the request is accepted and nothing is
rendered; it does not establish whether the drop happens in the WeChat backend
or in client rendering. Treat this as an unsupported/unreliable platform path
rather than a confirmed backend-side limitation; there is currently no working
outbound voice option.

Therefore:

- To let a recipient actually hear audio, send an audio file attachment. That is
  the only reliable path today.
- Do not read "the protocol has a `VOICE` type" as "native voice bubbles are
  supported".
- Treat **client-side rendering** as the delivery signal for media messages: an
  HTTP 200 or `ret = 0` only means the request was accepted, not that the
  recipient sees anything. Verify both the business return code and the actual
  client display.

## Uninstall

> [!WARNING]
> Do not uninstall when replacing Tencent's package. Use the
> [install command](https://openclaw-weixin.newfuture.cc/en/#connect-wechat)
> instead.

Back up `~/.openclaw/openclaw.json` first if you may want to reinstall: current
OpenClaw versions remove the plugin entry and owned
`channels.openclaw-weixin` configuration during uninstall.

```bash
openclaw plugins uninstall openclaw-weixin
```

## Troubleshooting

### "requires OpenClaw >=2026.6.1" error

Your OpenClaw version is too old for this plugin version. Check with:

```bash
openclaw --version
```

Upgrade OpenClaw before installing this package. The community package does not
publish a legacy compatibility line.

### Channel shows "OK" but doesn't connect

Enable the plugin, reload or restart the actual unit that runs OpenClaw, and
probe the channel again:

```bash
openclaw plugins enable openclaw-weixin
openclaw channels status --probe
```

## Developer Documentation

- [Community and Tencent distributions](https://openclaw-weixin.newfuture.cc/en/distributions.html)
- [Backend API protocol](https://openclaw-weixin.newfuture.cc/en/backend-api.html)
- [Architecture](https://openclaw-weixin.newfuture.cc/en/architecture.html)
