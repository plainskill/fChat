# fChat

Chat built with decentralized leadership in mind. No more evil admins. No more 1st amendment violations. Welcome to fChat.

## Building

```sh
# Client only
node build.mjs

# Client + relay (requires Go)
node build.mjs --dev   # dev build (sourcemap, no relay)
node build.mjs         # production build (minified + relay binary)
```

Output goes to `dist/`:
- `dist/index.html` — the client (single-file SPA)
- `dist/fchat-relay` — the relay binary (production builds only)

## Running the Relay

The relay is a WebSocket server that stores messages for offline peers.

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
2. Client signs the nonce with their P-256 key → sends `{ "type": "auth", "pubkey": "<hex>", "sig": "<base64url>", "nonce": "<hex>", "username": "...", "usageKey": "..." }`
3. Server verifies signature → sends `{ "type": "auth_ok" }` or `{ "type": "auth_fail", "reason": "..." }`
4. Authenticated client sends `{ "type": "subscribe", "roomId": "<id>" }`
5. Server sends stored messages as `{ "type": "sync_response", "roomId": "<id>", "messages": [...] }`
6. Client sends `{ "type": "message", "message": { ... } }` → server broadcasts to other room subscribers
7. Client can request sync with `{ "type": "sync_request", "roomId": "<id>", "since": <timestamp> }`

### Building from source

```sh
cd relay && go build -o ../dist/fchat-relay .
```