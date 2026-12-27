# Realtime whiteboard: Requirements

> A whiteboard in the browser where several people draw, write notes and chat at the same time. One link opens the room, without an account.

**Time budget:** 4 days × 5 h/day = 20 h (plan: ≈ 21 h, slightly tight) · **Written:** 2026-12-27

## Goal and audience

- **Problem:** drawing an idea together at a distance usually means making an account and installing something first.
- **For whom:** recruiters, who should see two browsers in sync in under 10 seconds; classmates who want to sketch together.
- **Why build it:** portfolio piece and learning goal. It's my **networking** project: WebSockets, a message protocol, latency, disconnections, and several people changing the same thing at once.

## Must-have (v1)

| # | Feature | Estimate |
|---|---|---|
| 1 | I create a room in one click and share its link; others join with a nickname, on a phone or a computer. "Open in two tabs" shows it to someone who is alone | 1.5 h |
| 2 | We draw at the same time and see each other's strokes and cursors live: pen with colours, rectangle, circle, arrow, eraser, undo of my own last action. I can download the board as an image | 6 h |
| 3 | We add sticky notes, and move and edit them, even two people at once | 3 h |
| 4 | We chat, and see who is online | 1 h |
| 5 | I can count on it: after a lost connection I come back by myself to the current board, a board is kept 24 hours after the last person leaves, and nobody can flood it | 2.5 h |
| | Load test: 100 simulated users, latency measured | 1.5 h |
| | Setup, putting it online, README | 3 h |
| | Polish slot (fixes from real use) | 2.5 h |
| | **Total** | **≈ 21 h** / 20 h budget |

If time runs out, cut in this order: the circle, then editing a note's text after it's created.

## Nice-to-have (v1.1+)

- **Zoom and an endless board:** v1 has one fixed-size board, scaled to fit the screen.
- **Undo several steps, and redo:** one step covers most mistakes.
- **Copy, resize or move shapes:** only notes can be moved in v1.
- **A `ws-protocol` skill:** my plan listed it to keep a Python server and a TypeScript page in step. With one language on both sides, one shared file does that job.

## Out of scope

Things I'll be tempted to add, but won't in this version:

- User accounts, private messages, voice or video.
- Boards kept forever.
- CRDTs (data structures that merge changes made offline): the server is always there to decide the order, so they aren't needed.
- A public list of rooms: a room exists only for the people who have its link.

## Tech stack

| Part | Choice | Why |
|---|---|---|
| Server | Cloudflare Workers with **Durable Objects**, TypeScript | One small server per room, free, and no one-minute wake-up for the first visitor |
| Connection | WebSockets, written by hand (no Socket.IO) | The point of the project is to understand them |
| Page | React, Vite, HTML canvas, served by the same Worker | One address and one deployment |
| Messages | One shared file of types, checked with `zod` on arrival | The page and the server can't drift apart, and a broken or hostile message is refused |
| Storage | The room's own SQLite storage, erased by an alarm after 24 h | Built into Durable Objects; nothing else to host |
| Tests | Vitest with a real local Durable Object; Playwright with two browsers | Checks the server's rules, then what two people really see |

### How two people stay in sync

- **The server decides the order.** Every change goes through the room's server, which numbers it and sends it to everyone. Everybody applies the same changes in the same order.
- **My own drawing appears at once,** before the server answers, so it never feels slow.
- **A note has one winner:** if two people change the same note at the same moment, the last change to reach the server wins, for everyone. Moving a note and editing its text are separate changes, so one doesn't erase the other.
- **After a disconnection,** the page asks for the whole board again: simple, and always right.
- **At most 20 updates per second per person** for cursors and strokes. Cursors are never saved; a stroke is saved once, when it's finished.

### Limits

| What | Limit |
|---|---|
| People per room | 20 |
| Size of one message | 16 KB |
| Messages per person | about 30 per second, then ignored; disconnected if it goes on |
| Items on a board | 5,000 |
| New rooms | about 10 per minute per visitor. Approximate: Cloudflare counts per connection, so it stops a simple script, not a determined person |

## Day-by-day plan

Each day ends on something I can demo.

### Day 1: Two browsers, one board

> **Summary:** Write the message protocol and the room's server, then a page where a pen stroke appears live in another browser. It goes online on the first day, because a network project that only works on my own computer proves nothing. **Result:** I draw on my phone and it appears on my computer.

- [x] Me: create a free Cloudflare account (Claude opens the page)
- [x] Shared message types, with checks on everything the server receives
- [x] Room server: join with a nickname, leave, send to everyone, send the board to newcomers; with tests
- [x] Page: create a room, share the link, pen with colours, other people's cursors
- [ ] Put it online, and try it with my phone and my computer
- **Demo at the end of the day:** a line drawn on my phone appears on my computer.

### Day 2: The full toolbox, and connections that drop

> **Summary:** Add the other drawing tools and the chat, then make the room survive a bad network and bad visitors. **Result:** I can turn my Wi-Fi off and on and lose nothing.

- [x] Rectangle, circle, arrow, eraser, undo of my own last action
- [x] Chat, and the list of people online
- [x] Automatic reconnection, with a visible "reconnecting" state
- [x] Board kept 24 hours after the last person leaves, then erased
- [x] Limits: message size and rate, people per room, items per board, new rooms
- **Demo at the end of the day:** Wi-Fi off, someone else draws, Wi-Fi on: the board is up to date.

### Day 3: Notes, then real use

> **Summary:** Add sticky notes, the hardest part because two people can change the same one, then use the board for real and fix what's wrong. **Result:** a board I would really use with classmates.

- [x] Sticky notes: add, move, edit, delete; test with two people changing the same note
- [x] Download the board as an image
- [x] "Open in two tabs" button. Built as one page with the board twice, side by side: with two tabs, you never see both at once
- [ ] Me: use it for 10 minutes with someone, or on two devices, and write down what's annoying
- [ ] Fixes and upgrades found by using it for real, added here as I find them
  - [x] Opened a few seconds after an update, the page could miss its style sheet and its canvas grew without end: fixed size, and the page repairs itself
  - [x] On half a laptop's screen (the side-by-side page), the pen and the thickest line were cut off, and on 320-pixel phones the pen and undo: everything fits now, and a test checks it
- **Demo at the end of the day:** a real brainstorm on it, from two devices.

### Day 4: Measure and ship

> **Summary:** Measure how it behaves with many people, explain how it works, and publish. **Result:** the repo is public with real numbers, and Project 8 has its card.

- [x] Load test: 100 simulated users in 10 rooms, median and slowest latency written down as measured: 15 to 17 ms and 254 to 427 ms over three runs
- [x] Test with two real browsers in CI
- [x] README with a GIF of two cursors, a diagram, the protocol, and a Wireshark capture of the WebSocket handshake
- [x] Security check (no secret and no private email in the history), make the repo public
- [x] Portfolio card (`/add-project-to-portfolio`), interview questions in `docs/INTERVIEW.md`, `/learning-log`
- **Demo at the end of the day:** a stranger opens the link, clicks "Open in two tabs", and understands.

## Definition of done

Every item must be testable by someone else.

- [ ] Two people on different devices open the same link, draw at the same time, and see the same board
- [x] A person who loses the connection for 30 seconds comes back to the current board without reloading the page
- [x] Two people who move and edit the same note at once end up with the same note
- [x] Undo removes my last action, and never someone else's
- [x] A message that is too big, badly formed or sent too fast doesn't disturb the others in the room
- [x] A board is still there after everybody has left and come back, and is erased after 24 hours
- [ ] It works on a phone, with a finger
- [x] The README gives the latency measured with 100 simulated users, and how to run the test again
- [x] Tests pass in CI, and the repo is public with no secret in its history

## Risks

| Risk | What to do if it happens |
|---|---|
| Durable Objects are new to me | Day 1 covers only the simplest room. If it blocks for more than half a day: a Node.js server on Render, with the same messages and the same page |
| A sleeping room forgets what it had in memory (that's how Durable Objects stay free) | Everything that matters is saved; a test wakes a sleeping room and checks the board |
| The free daily limit is reached (100,000 requests; 20 messages count as one) | It stops until midnight UTC. Slower updates when nobody moves, and a clear message on the page |
| Someone draws or writes something offensive | Rooms are private, not listed, and erased after 24 hours |
| The latency isn't as good as the example in my plan (50 ms) | Publish the real number, and say where it was measured from |
| Tight budget (21 h for 20 h) | The cuts are listed under the must-haves |
