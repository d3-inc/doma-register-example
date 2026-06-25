# doma-register-example

A small Node.js script that registers a domain on the **Doma Protocol** testnet.
Give it a domain name and a funded wallet — it checks availability, pays, and
registers, printing each step along the way. Everything is in one file,
[`register.mjs`](register.mjs).

## What you need

- **Node.js 20.12+**
- A **Doma API key** (standard SUBGRAPH access)
- A **wallet** with a little testnet ETH (for gas) and test USDC (for the ~$12 fee)
- An **email address** you can check — registration sends a verification code to it

## Setup

```bash
git clone git@github.com:d3-inc/doma-register-example.git
cd doma-register-example
npm install
cp .env.example .env
```

Then open `.env` and set:

- `DOMA_API_KEY` — your Doma API key
- `PRIVATE_KEY` — the wallet that pays for and receives the domain
- `REGISTRANT_EMAIL` — a real email you can check (gets the verification code)

## Usage

```bash
node register.mjs myname.com       # register for 1 year
node register.mjs myname.com 2     # register for 2 years
```

By default it pays with test USDC. To pay with testnet ETH instead:

```bash
PAYMENT=native node register.mjs myname.com
```

During registration it emails a verification code and waits for you to paste it
back in. Output looks like:

```
1. myname.com is available — $12.49
2. Interstellar: $12.49/yr × 1yr
3. verification code emailed to you@example.com
   enter the code: ABC123
   contact verified (handle 6506…435)
4. order 1:21d7…082 — pay 12.49 USDTEST
   approved — https://explorer-testnet.doma.xyz/tx/0x1acd…
5. paid — https://explorer-testnet.doma.xyz/tx/0x32ff…
6. finalizing…
   COMPLETED

Done 🎉
```

## Configuration

Everything has a testnet default; override any of these in `.env` (full list in
[`.env.example`](.env.example)):

| Variable | Default | Notes |
| --- | --- | --- |
| `DOMA_API_KEY` | — | **required** |
| `PRIVATE_KEY` | — | **required** |
| `REGISTRANT_EMAIL` | — | **required** — receives the verification code |
| `PAYMENT` | `usdtest` | `usdtest` (test USDC) or `native` (testnet ETH) |
| `DOMAIN` / `YEARS` | — / `1` | alternative to passing them as arguments |
| `REGISTRANT_*` | placeholder | other WHOIS contact fields (name, address, phone) |

It connects to Doma testnet (`https://api-testnet.doma.xyz`, chain `97476`) out of
the box. Registrations are real on testnet, so the domain is actually registered to
your wallet.
