# fChat

Chat built with decentralized leadership in mind. No more evil admins. No more 1st amendment violations. Welcome to fChat.

## Building

```sh
node build.mjs --dev   # dev build (client only, inline sourcemap)
node build.mjs         # production build (minified client + relay binary; requires Go for the relay)
```

Everything is bundled from lockfile-pinned npm dependencies into the
single `dist/index.html` — no runtime CDN imports.

Output goes to `dist/`:
- `dist/index.html` — the client (single-file SPA)
- `dist/fchat-relay` — the relay binary (production builds only)

## Running the Relay

The relay is a WebSocket server that stores messages for offline peers. Storage is per-recipient: a message is stored for the pubkeys subscribed **at send time**, so a peer that was not subscribed when a message was sent cannot retrieve it via relay sync later.

### Quick start

```sh
./dist/fchat-relay
```

Listens on `:8080` with open access (no usage key).

### Configuration

| Flag | Default | Description |
|------|---------|-------------|
| `-addr` | `:8080` | Listen address |
| `-db` | `relay.db` | SQLite database path |
| `-usage-key` | (empty) | Require this key from clients (empty = open access) |
| `-max-msg-age` | `168h` | Evict messages older than this (7 days) |
| `-msg-rate` | `1.0` | Messages/second per client |
| `-msg-burst` | `10` | Burst allowance per client |
| `-allowed-origins` | (empty) | CORS origins (empty = allow all) |
| `-max-conns` | `0` (unlimited) | Max concurrent connections |
| `-trusted-proxies` | `0` | Trusted reverse proxies (enables `X-Forwarded-For` trust) |
| `-tls-cert` / `-tls-key` | (empty) | TLS certificate/key for standalone HTTPS/WSS (must be set together) |

### Examples

```sh
# Open relay on port 8080
./dist/fchat-relay

# Restricted access with usage key
./dist/fchat-relay -usage-key "my-secret-key"

# Custom port with CORS restriction
./dist/fchat-relay -addr :9000 -allowed-origins "https://chat.example.com"

# Longer retention, higher rate limit
./dist/fchat-relay -max-msg-age 720h -msg-rate 5.0 -msg-burst 50
```

### Adding a relay in fChat

1. Open Settings → Relays
2. Enter the WebSocket URL (e.g. `wss://relay.example.com/ws/`)
3. If the relay requires a usage key, enter it in the usage key field
4. Click Add

When connected, the relay stores messages and delivers them to offline peers when they reconnect. Room status shows a "relay" indicator when connected.

### Protocol

The relay uses a simple challenge-auth protocol:

1. Client connects → server sends `{ "type": "challenge", "nonce": "<hex>" }`
2. Client signs the domain-separated nonce (see below) with their P-256 key → sends `{ "type": "auth", "pubkey": "<hex>", "sig": "<base64url>", "nonce": "<hex>", "username": "...", "usageKey": "..." }`
3. Server verifies signature → sends `{ "type": "auth_ok" }` or `{ "type": "auth_fail", "reason": "..." }` (failed attempts rotate the nonce; the connection is dropped after 5)
4. Authenticated client sends `{ "type": "subscribe", "roomId": "<id>" }`
5. To fetch stored messages the client then sends `{ "type": "sync_request", "roomId": "<id>", "since": <timestamp> }` — subscribing alone does not send history. The server replies `{ "type": "sync_response", "roomId": "<id>", "messages": [...] }` (oldest first, capped at 1000).
6. Client sends `{ "type": "message", "message": { ... } }` → server broadcasts `{ "type": "message", "roomId": "<id>", "from": "<sender pubkey>", "message": { ... } }` to other room subscribers and stores the message for current subscribers.

Signature format: the client signs the domain-separated string
`fchat-relay-auth-v1\n<nonce>` (not the bare nonce). The signature is
ECDSA P-256 over SHA-256 of that string, encoded either as DER or as raw
P1363 `r||s`, base64url; `s` must be in the low half of the curve order,
and the pubkey must be canonical lowercase 128-char hex (`x||y`).

Other relay endpoints: `GET /` (service info), `GET /health` (`ok`),
`POST /upload` (file proxy; see the relay source). Message types also
include `read_receipt`, `read_receipt_request`, `unsubscribe`, and
`rate_limited`.

### Building from source

```sh
cd relay && go build -o ../dist/fchat-relay .
```

## License

AGPL-3.0-or-later — see `LICENSE`.

## Upgrading

v0.2.0 changed wire signatures (chat/vote/proposal/read-receipt signatures now bind the room code, relay auth is domain-separated and DER/low-S, control messages require signatures from the verified peer identity). Clients and relays must be upgraded together; messages signed under the old format will not verify and are dropped on sync.
