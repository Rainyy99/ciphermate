# CipherMate

A chess endgame puzzle against a mystery bot. Its difficulty tier and move-selection seed are rolled **encrypted on-chain** with Zama FHE — nobody can read them during the round. After the round, the seed is revealed publicly and anyone can replay the bot's moves to verify it played fair.

**BOARD: PUBLIC — MOVES: PUBLIC — BOT: SEALED**

- Smart contract (Sepolia testnet): `0xc98BC192c0Fafaba7f567F90229A9465351eCf8c`
- Built for the Zama Developer Program Season 5 (Confidential Gaming)
- This repository holds the static frontend (Neo-Brutalist build). It expects the CipherMate house backend at the URL in `config.js` for live rounds.
- Fonts (Archivo Black, Space Mono) are loaded from the Google Fonts CDN; all other assets are self-contained in this repo.
