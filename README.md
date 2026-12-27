# realtime-whiteboard

> A whiteboard in the browser where several people draw, write notes and chat at the same time. One link opens the board, without an account.

**Try it:** [realtime-whiteboard.e54sacha.workers.dev](https://realtime-whiteboard.e54sacha.workers.dev). Alone? Click *"Open it twice, side by side"* and be both people.

[![Two browsers on the same board: both draw at once, then one writes on a note while the other moves it](docs/demo.gif)](https://realtime-whiteboard.e54sacha.workers.dev)

[![tests](https://github.com/E54Sacha/realtime-whiteboard/actions/workflows/tests.yml/badge.svg)](https://github.com/E54Sacha/realtime-whiteboard/actions/workflows/tests.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?logo=cloudflareworkers&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-003B57?logo=sqlite&logoColor=white)

**With 100 simulated people drawing at once, a movement reaches the others in 15 to 17 ms (median).** [How I measured it](#load-test)

## Features

- **Draw together, live:** pen, rectangle, circle, arrow and eraser. Lines appear on the other screens while they're being drawn, with everyone's cursor and name.
- **Share sticky notes:** one person can write on a note while someone else moves it, and neither change is lost.
- **Undo safely:** it cancels your own last action, never someone else's.
- **Lose the connection without losing anything:** keep drawing offline. Your work is sent, once, when the connection comes back.
- **Chat, and keep the result:** download the board as an image. A board is erased 24 hours after the last person leaves.

## Architecture

```mermaid
flowchart LR
  A["Ana's page<br/>React + canvas"] <-->|"WebSocket"| R
  B["Bo's page<br/>React + canvas"] <-->|"WebSocket"| R
  A -->|"create a room"| W["Worker<br/>routes, limits per visitor"]
  W --> R["Room<br/>one Durable Object per board"]
  R --> D[("Its own SQLite<br/>items, chat, people")]
  P["shared/protocol.ts<br/>message types + checks"] -.-> A
  P -.-> R
```

Each board is one [Durable Object](https://developers.cloudflare.com/durable-objects/): a small server with its own storage, which handles its messages one after the other. That gives every change one order, the same for everybody. When nobody moves, the room sleeps while its connections stay open, so everything that matters is in SQLite and not in memory.

## The protocol

The WebSocket part is written by hand, without Socket.IO. The page and the server import the same file, [`shared/protocol.ts`](shared/protocol.ts), and the server checks every message with `zod`. There are two kinds of messages, because they need opposite things:

| | Live messages | Actions |
|---|---|---|
| **Which** | cursor, line being drawn, note being dragged | add, erase, move, edit, delete, undo, chat |
| **If one is lost** | no problem, the next one replaces it | must arrive, exactly once |
| **How** | sent at most 20 times per second, never saved | numbered, kept by the page until the server answers `ack` |

An example where the connection drops at the worst moment, after the server has saved the line but before Ana's page knows it:

```mermaid
sequenceDiagram
  participant A as Ana's page
  participant R as Room
  participant B as Bo's page
  A->>R: add, n = 7
  R->>B: added, item 42
  R--xA: ack 7 (connection lost)
  Note over A: keeps action 7
  A->>R: join, same secret
  R->>A: welcome: the whole board, last action handled = 7
  Note over A: 7 is done: nothing to send again
```

- **My own drawing appears at once,** without waiting for the server. What isn't confirmed yet is replayed on top of the server's board.
- **When two people change the same note,** the last change to reach the server wins, for everyone. Moving and writing are separate changes, so they don't compete.
- **I don't use CRDTs** (data structures that merge changes without a server): the room is always there to decide the order.

### What it looks like on the network

A WebSocket starts as a normal HTTP request that asks to switch. This is from a real capture, [`docs/handshake.pcap`](docs/handshake.pcap), made with a local server because the public site is encrypted. Open it in Wireshark with *Decode As… → port 4173 → HTTP*.

```
 1-3  TCP        SYN / SYN, ACK / ACK                     the TCP connection opens
   8  HTTP       GET /api/rooms/BcJwktHyDGFxkGCKyBHFqA    the page asks to switch
                   connection: upgrade
                   upgrade: websocket
                   sec-websocket-version: 13
                   sec-websocket-key: y6CeuPCzFf2Z9FholweYFg==
  10  HTTP       101 Switching Protocols                  the server agrees
                   Sec-WebSocket-Accept: 7zjoF3HroILj8sHU64/Czo/6ZjI=
  12  WebSocket  Text [MASKED]  {"type":"join","secret":"d441f4f0-…","name":"Ana"}
  13  WebSocket  Text           {"type":"welcome","you":"9faa206a-…","people":[…],"items":[],…}
  15  WebSocket  Text [MASKED]  {"type":"chat","n":1,"text":"Hello"}
  18  WebSocket  Text           {"type":"ack","n":1}
  23  WebSocket  Connection Close [MASKED]  1000 (normal)
```

`Accept` is the SHA-1 of the key followed by a fixed text from the standard: it proves that the server understood the request as a WebSocket. Browsers must mask what they send, and servers must not.

## Load test

100 simulated people in 10 rooms for 30 seconds, against the public site. Each one moves their cursor 20 times per second and finishes a line every 2 seconds. That's about 2,000 messages per second in, and 18,000 out. Three runs on 27 December 2026:

| From one person to another | Median | 95% under | Slowest |
|---|---|---|---|
| Cursor | 15 to 17 ms | 31 to 43 ms | 254 to 427 ms |
| Finished line, saved first | 25 to 27 ms | 40 to 46 ms | 226 to 412 ms |
| *Network alone, for comparison* | *13 to 14 ms* | *26 to 33 ms* | *94 to 427 ms* |

No message was lost, no connection dropped, and everyone in a room ended with the same board.

**What these numbers don't say:** all 100 people ran on one computer in France, close to a Cloudflare data centre. Someone further away waits longer, and the time needed to draw on the screen isn't counted.

```bash
npm run load -- https://realtime-whiteboard.e54sacha.workers.dev 10 10 30    # address, rooms, people per room, seconds
```

## Limits

| What | Limit |
|---|---|
| People per board | 20 |
| One message | 16,384 characters, and it must match the protocol |
| Messages per person | 30 per second, then ignored; disconnected if it goes on |
| Items per board | 5,000 |
| New boards | about 10 per minute per visitor |

A board's address contains 128 random bits and isn't listed anywhere. Anyone who has the link can draw and erase, so don't put anything secret on it.

## Run it locally

**Requirements:** Node.js 24+. No Cloudflare account is needed: the server runs on your computer.

```bash
git clone https://github.com/E54Sacha/realtime-whiteboard.git
cd realtime-whiteboard
npm install
npm run types    # types for the Cloudflare runtime
npm run dev
```

**Tests:** 43. The server's 38 run in Cloudflare's own runtime with real WebSockets and storage. The other 5 use real browsers, and one of them cuts the connection for 30 seconds.

```bash
npm test
npx playwright install chromium    # once
npm run test:browsers
```

## Project structure

```
shared/protocol.ts     every message, its checks and the limits; used by both sides
worker/
  index.ts             creates rooms and sends visitors to the right one
  room.ts              one board: order, storage, undo, limits
src/
  room-client.ts       the connection: reconnects, keeps unanswered actions, shows my changes at once
  Board.tsx            the canvas and the tools
  Notes.tsx            sticky notes
  SideBySide.tsx       the same board twice, for someone alone
tests/                 the server's rules
e2e/                   two real browsers
load/                  the load test
```

## What I learned

- **Exactly once is something you build:** a network can lose the message or the answer, and the sender can't tell which. A number on each action, and a server that remembers the last one, solve both.
- **Not every message deserves the same care:** repeating an old cursor position is worse than losing it.
- **Measure in the right place:** on my laptop, the development server took seconds to deliver messages with 100 people. The real one took 17 ms.
- **Record a demo early:** making the GIF showed that two tool buttons were cut off on half a laptop's screen. That's now a test.

## What I'd do differently

- When two people type on the same note at the same moment, both see the same text but some letters are lost. Showing who is writing, or merging the text letter by letter, would fix it.
- After each reconnection, the server sends the whole board. Sending only what changed would be lighter for big boards.

## License

MIT, see [LICENSE](LICENSE).
