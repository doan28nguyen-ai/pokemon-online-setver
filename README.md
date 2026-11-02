# Pokémon Online Server — 1v1

Node.js + Express + Socket.IO room relay for Pokémon Arena v51.

## Deploy
- Runtime: Node.js 18 or newer.
- Build command: `npm install`
- Start command: `npm start`
- Enable WebSocket support and use the public HTTPS service URL in the game.

## Protocol
- `room:create` with `{ pokemon, map }` creates a six-character room.
- `room:join` with `{ code, pokemon }` joins the room.
- `room:ready` returns both players' Pokémon selections and seat numbers.
- `combat:state` relays a bounded fighter snapshot (position, HP, statuses, cooldowns and special-state metadata), limited to 30 packets/sec per socket.
- `combat:action` relays skill/basic/dodge input, limited to 16 packets/sec per socket.
- Disconnect or leaving immediately notifies the remaining player and closes the one-match room.
- `GET /health` returns server status.

The server is a relay, not an authoritative anti-cheat simulation. Test the client on two devices before public release; network latency, browser performance and Pokémon-specific timing can affect how closely both screens match.


## Protocol 3 (phòng chờ trước trận)

Khi người thứ hai vào phòng, server gửi `room:ready` cho cả hai và giữ phòng ở trạng thái chờ. Chỉ khi chủ phòng (seat 0) gửi `room:start`, server mới phát `room:started` cho cả hai máy và bật đồng bộ chiến đấu.


## v3 waiting-room start event

This version supports `room:start`, broadcasts `room:started` to both players, and acknowledges the host request. The `/health` endpoint reports `protocol: 3`; verify this after Render finishes deploying.
