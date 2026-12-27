# What I learned building realtime-whiteboard

## 2026-12-27

- **Concept:** exactly once: a network can lose the message or its answer, and the sender can't tell which. So each action has a number, is sent again until it's confirmed, and the server skips the ones it already knows.
- **Decision:** on a sticky note, the last change to reach the server wins, and moving and writing are separate changes. No CRDT, because the server is always there to decide the order.
- **Concept:** measure the real site: with 100 simulated people, the development server on my laptop took seconds, and the real site 17 ms. The median and the slowest say more than an average.
- **Bug:** two buttons were cut off on half a laptop's screen → the layout only adapted to upright screens → closer buttons at that width, and a test that checks 7 screen sizes. Recording the demo is what showed it.
