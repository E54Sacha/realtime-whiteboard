# Interview practice: realtime-whiteboard

10 questions an interviewer could ask about this project, from easier to harder (intern / junior level). Answer out loud first, then open the answer to check. Written 2026-12-27.

**How to use it:** read the question, answer in 30 to 60 seconds as if someone were listening, then click "Answer". If you missed it, reread the file named in the answer.

---

## 1. The big picture (how it works)

Ana draws a line. What happens until Bo sees it?

<details><summary>Answer</summary>

While Ana draws, her page sends the new points at most 20 times per second as `preview` messages. The room passes them on to Bo at once and saves nothing. When she lifts the pen, her page sends one `add` action with the whole line. The room saves it in SQLite, gives it a number, and sends `added` to everyone. Bo's page then replaces the preview with the final line. Ana sees her own line immediately, without waiting for the server.

Files: `src/Board.tsx`, `src/room-client.ts`, `worker/room.ts` (`webSocketMessage`, `add`).
</details>

## 2. WebSocket or HTTP (networking)

Why not use normal HTTP requests? And how does a WebSocket start?

<details><summary>Answer</summary>

With HTTP, the server can only answer: to learn that Bo moved, Ana's page would have to ask again and again. A WebSocket stays open and both sides can speak at any time, with only a few bytes added to each message.

It starts **as** an HTTP request, with `Upgrade: websocket` and a random `Sec-WebSocket-Key`. The server answers `101 Switching Protocols` with the SHA-1 of that key plus a fixed text, which proves it speaks WebSocket. After that, the same TCP connection carries WebSocket frames.

Files: `README.md` (the capture), `docs/handshake.pcap`, `worker/room.ts` (`fetch`).
</details>

## 3. TCP or UDP (networking)

Games often use UDP for positions. Why is TCP fine here, and what does it cost?

<details><summary>Answer</summary>

TCP delivers everything, in order. If one packet is lost, the following ones wait for it to be sent again (**head-of-line blocking**), so a cursor can freeze for a moment and then jump. For a whiteboard at 20 updates per second, that's acceptable, and the lines and notes need reliable delivery anyway. A plain web page also can't open a UDP connection; WebRTC or WebTransport would be the options for a fast game.
</details>

## 4. A connection that dies silently (networking)

The Wi-Fi drops and nobody says goodbye. How does the page notice?

<details><summary>Answer</summary>

TCP alone can take minutes to notice. So when the page has heard nothing for about 8 seconds, it sends `ping`. If nothing has come back 8 seconds later, it considers the connection dead and opens a new one: about 16 seconds in the worst case. It waits longer after each failure (0.5 s, 1 s, 2 s, up to 8 s) to avoid hammering a server in trouble. It also listens to the browser's `online` and `offline` events, which are faster when they exist.

The `pong` is answered by Cloudflare without waking the room, so checking is nearly free.

Files: `src/room-client.ts` (`check`, `RETRY`), `worker/room.ts` (`setWebSocketAutoResponse`).
</details>

## 5. Exactly once (correctness)

The connection drops just after Ana sent a line. Did it arrive? How do you avoid losing it or drawing it twice?

<details><summary>Answer</summary>

Ana's page can't know: either the message or the answer was lost. So each action has a number, 1, 2, 3…, and stays in a list (the **outbox**) until the server answers `ack`. After reconnecting, the server says which number it handled last. The page forgets those and sends the others again. If an old number still arrives, the server skips it and only answers.

So it's "at least once" sending plus **deduplication** on the server, which together give exactly once.

Files: `worker/room.ts` (`act`), `src/room-client.ts` (`outbox`), `tests/room.test.ts`.
</details>

## 6. Two people, one note (concurrency)

Ana moves a note while Bo changes its text. Then both type on it at once. What happens in each case?

<details><summary>Answer</summary>

First case: nothing is lost. `move` and `edit` are separate actions that change different fields.

Second case: **last write wins**. The room handles messages one at a time, so there's always a last one, and everyone receives it. Both people end with the same text, but some letters are lost. I accepted that because notes are short. The proper fix is a merge letter by letter, with a CRDT or operational transformation, which is much more complex.

Files: `worker/room.ts` (`change`, `write`), `e2e/two-people.spec.ts`.
</details>

## 7. Showing it before it's confirmed (design)

Your own changes appear before the server answers. What can go wrong, and how do you handle it?

<details><summary>Answer</summary>

This is an **optimistic update**. The server may refuse the change (board full), or someone else's change may come first. So the page keeps two things apart: what the server has confirmed, and the outbox. What's shown is the confirmed state with the outbox replayed on top (`predict`). When an answer arrives, the action leaves the outbox and the view is calculated again, so a wrong guess corrects itself.

Files: `src/room-client.ts` (`predict`).
</details>

## 8. A server that sleeps (architecture)

A Durable Object can disappear from memory at any time. What did that change in your code?

<details><summary>Answer</summary>

When nobody is active, Cloudflare removes the object from memory but keeps the WebSockets open (**hibernation**), which is why idle rooms cost nothing. At the next message the object is created again, with empty variables. So the board, the chat and each person's last action are in SQLite, and who is behind each connection is attached to the connection itself. The only thing kept in memory is the message allowance, and forgetting it is harmless.

A timer wouldn't survive either, so the 24-hour deletion uses an **alarm**, which the platform stores.

Files: `worker/room.ts` (class comment, `serializeAttachment`, `alarm`).
</details>

## 9. Someone hostile (security)

The link is public and there are no accounts. How could someone attack this, and what stops them?

<details><summary>Answer</summary>

- **Broken or huge messages:** size limit, then `zod` checks every field. Anything else closes that connection only.
- **Flooding:** a token bucket per connection (30 messages per second, bursts of 60). Extra messages are ignored, and someone who goes on is disconnected.
- **Guessing a board:** the address has 128 random bits.
- **Pretending to be someone:** each page has a secret that the server never shows to others; the public id isn't enough to come back as that person.
- **Another website using the API:** the `Origin` header is checked, because the browser's same-origin rule doesn't protect WebSockets.

What I don't stop: someone who has the link can erase everything. And an attacker with many addresses can go around the limits per visitor.

Files: `worker/index.ts`, `worker/room.ts` (`allowed`, `parse`), `shared/protocol.ts`.
</details>

## 10. The numbers (measuring and scaling)

You say 15 to 17 ms with 100 people. How did you measure it, what's wrong with that number, and what breaks first with more people?

<details><summary>Answer</summary>

All 100 simulated people run in one program, so sending and receiving use the same clock, with no synchronisation problem. I report the median, the 95th percentile and the slowest, because an average hides the bad moments. I also measured the network alone (13 to 14 ms): most of the time is the trip, not my code.

Its limits: one place (France, near a data centre), a good connection, 30 seconds, and no time for drawing on the screen.

More rooms are easy, since each one is a separate object. More people **in one room** is the hard part: each movement is sent to everybody else, so messages grow with the square of the number of people (10 people: 90 per round, 20 people: 380). That's one reason for the limit of 20. Next I'd group the cursors and send one message per 50 ms for all of them.

Files: `load/load-test.ts`, `README.md` (Load test).
</details>
