## Before you finish a change

1. `node --check server.js`
2. Reload `/history` in the browser and check the console for errors.

## Where things are

- Vocabulary: `GLOSSARY.md`. Use its terms and avoid the words under `_Avoid_`.
- Decisions: `docs/adr/`. Add one only when a decision is hard to reverse, surprising without context, and a real trade-off.

## Safety

The `plans/` folder (or whatever `FOCUS_ROOT` points to) holds real daily plans. Never test on them. Point `FOCUS_ROOT` at a temporary copy instead.
