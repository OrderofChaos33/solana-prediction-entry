# SINCOR Prediction Market — Solana (Devnet)

A binary prediction market built natively on Solana for the Solana
Foundation **Perps and Prediction Markets** hackathon (December 2026).
Written from scratch during the hackathon window as a native Rust program
(no Anchor) with a TypeScript client, an end-to-end lifecycle demo, and
integration tests — all running on **Solana devnet**.

> Everything here runs on **devnet only**. All keypairs are fresh
> throwaway devnet keys. No real funds, no mainnet, no founder keys.

## What it does

1. **CreateMarket** — an authority creates a market (question stored
   on-chain) with a program-owned SOL vault (PDA).
2. **Buy** — anyone buys YES or NO shares with devnet SOL
   (1 lamport = 1 share). Funds land in the vault; per-user positions are
   tracked in PDA accounts.
3. **Resolve** — only the market authority can resolve, once, YES or NO.
4. **Claim** — winners split the *entire* pool (both sides)
   proportionally to their winning shares:
   `payout = winning_shares × total_pool / winning_pool`.
   Losers, double-claims, early claims, late buys, and non-authority
   resolves are all rejected on-chain with distinct error codes.

## Layout

- `program/` — native Rust program (`solana-program`), PDA state for
  markets, vaults, and positions; payout math unit tests in `src/lib.rs`.
- `client/` — TypeScript (web3.js) client:
  - `lib.js` — PDA derivation, instruction builders, tx helpers.
  - `demo.js` — full lifecycle demo; prints every tx signature and
    writes `demo-output.json`.
  - `test.js` — integration tests on devnet (happy path, two-winner
    proportional split, and six failure cases).
  - `config.json` — cluster + program id.

## Program

- Program ID (devnet): `3G3zXLQgYMuhTSPetD8i3e9iUvsyW4oZHsVWEd3dbEQq`
- Build: `cd program && cargo build-sbf` (dependency versions are pinned
  in `Cargo.toml`/`Cargo.lock` so the Agave 2.0 SBF toolchain can build
  the graph).
- Deploy: `solana program deploy target/deploy/prediction_market.so --url devnet`

## Funding note (why the client uses a funder wallet)

The public devnet RPC faucet is closed (HTTP 410, "The RPC faucet is
closed on this cluster"), and the web faucet requires a browser captcha.
The client therefore funds all demo/test accounts by transfer from a
single funder wallet (`FUNDER_KEYPAIR_PATH`, a throwaway devnet keypair)
that is itself topped up with devnet SOL (proof-of-work faucet /
web faucet). See `client/lib.js`.

## Run it

```bash
cd client && npm install
npm run demo   # full lifecycle with real devnet tx signatures
npm test       # integration tests (incl. failure cases)
cd ../program && cargo test   # payout-math unit tests
```
