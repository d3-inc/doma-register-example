# doma-register-example

A small Node.js script that registers and renews domains on the **Doma Protocol**
testnet. Give it a domain name and a funded wallet — it checks availability, pays,
and registers (or renews), printing each step along the way. Everything is in one
file, [`register.mjs`](register.mjs).

It's the runnable companion to the **[Domain Registration guide](https://docs.doma.xyz/api-reference/domain-registration)**, which walks through each step (and both contact-upload options) in detail.

## What you need

- **Node.js 20.12+**
- A **Doma API key** (standard SUBGRAPH access; a `VERIFIED_CONTACTS_UPLOAD` key is optional — see [Contact upload](#contact-upload))
- A **wallet** with a little testnet ETH (for gas) and test USDC (for the ~$12 fee)
- An **email address** you can check — the default contact flow sends a verification code to it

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

### Contact upload

ICANN requires verified WHOIS contact details. The script supports both ways to
provide them:

- **Email verification** (default, standard API key) — Doma emails a code to
  `REGISTRANT_EMAIL` and the script waits for you to paste it back in.
- **Pre-verified upload** (privileged API key) — if your key has the
  `VERIFIED_CONTACTS_UPLOAD` permission, set `VERIFIED_CONTACTS_UPLOAD=true` to
  upload the contact directly and skip the email code prompt:

  ```bash
  VERIFIED_CONTACTS_UPLOAD=true node register.mjs myname.com
  ```

With the default email path, output looks like:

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

### Renewing a domain

Renewals skip availability and contact verification, and **you don't have to own
the name** — anyone can pay to extend a registration:

```bash
node register.mjs renew myname.com       # renew for 1 year
node register.mjs renew myname.com 2     # renew for 2 years
```

Output:

```
1. Interstellar: $12.49/yr × 1yr (renew)
2. order 1:c938…ed1 — pay 12.49 USDTEST
   approved — https://explorer-testnet.doma.xyz/tx/0x2b2d…
3. paid — https://explorer-testnet.doma.xyz/tx/0x16e8…
4. finalizing…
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
| `REGISTRANT_EMAIL` | — | **required** — WHOIS contact email; receives the verification code on the default path |
| `PAYMENT` | `usdtest` | `usdtest` (test USDC) or `native` (testnet ETH) |
| `VERIFIED_CONTACTS_UPLOAD` | unset | set `true` to use the pre-verified upload path (requires a privileged key) |
| `DOMAIN` / `YEARS` | — / `1` | alternative to passing them as arguments |
| `REGISTRANT_*` | placeholder | other WHOIS contact fields (name, address, phone) |

It connects to Doma testnet (`https://api-testnet.doma.xyz`, chain `97476`) out of
the box. Registrations are real on testnet, so the domain is actually registered to
your wallet.
