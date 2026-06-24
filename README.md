# doma-register-example

A standalone Node.js script that registers a domain through the **Doma Protocol**
on **devnet**, replicating the launchpad's _search → register_ flow with no
monorepo dependencies. Dependencies: [`viem`](https://viem.sh) (chain calls) +
[`graphql-request`](https://github.com/graffle-js/graphql-request) (API calls).

## What it does

1. **`availableDomains`** — check the name is available + list price.
2. **`domainPricing`** — registrar, per-year price, allowed term (min/max years).
3. **`uploadVerifiedRegistrantContacts`** — upload a WHOIS contact, get a
   `registrantHandle` (required for any REGISTRATION order).
4. **`createOrder`** — the backend returns a **signed payment voucher** + signature
   + the payment contract address.
5. **`Marketplace.pay(voucher, signature)`** — submit the on-chain payment
   (native ETH, or USDTEST with an automatic `approve`).
6. **`order(orderId)`** — poll until `VOUCHER_SIGNED → PAID → COMPLETED`.

> The backend (not you) signs the payment voucher with the registrar's marketplace
> key. Your wallet only **pays** on-chain — there is no client-side EIP-712 signing.

## Setup

```bash
git clone git@github.com:d3-inc/doma-register-example.git
cd doma-register-example
npm install
cp .env.example .env
# edit .env: set DOMA_API_KEY (SUBGRAPH + VERIFIED_CONTACTS_UPLOAD) and PRIVATE_KEY
```

Your wallet needs a little **devnet ETH for gas** (chain `97476`), plus the payment
currency: with `PAYMENT=usdtest` (default) fund it with USDTEST (`~$12.49` for a
.com); with `PAYMENT=native` you need ~the ETH-equivalent (~0.008 ETH for a ~$12 .com).

## Run

```bash
# dry run first — does everything except the on-chain payment
DRY_RUN=true node register.mjs myname.com

# real registration
node register.mjs myname.com           # 1 year (default)
node register.mjs myname.com 2         # 2 years
PAYMENT=native node register.mjs myname.com
```

You can also set `DOMAIN` / `YEARS` in `.env` and run `node register.mjs`.

## Devnet facts (defaults, baked in)

| Thing | Value |
| --- | --- |
| GraphQL API | `https://api-devnet.doma.xyz/graphql` (header `api-key`) |
| Chain | `eip155:97476` ("Doma Testnet"), native ETH |
| RPC | `https://rpc-testnet.doma.xyz` |
| Explorer | `https://explorer-testnet.doma.xyz` |
| Marketplace (`DOMA_PAYMENT`) | `0xBBcdF0B365AF6991ec2646b663da9f20628cF014` |
| USDTEST (mock USDC, 6dp) | `0x8725f6FDF6E240C303B4e7A60AD13267Fa04d55C` |
| Registrar (IANA) | `3784` |

## Notes & gotchas

- **API key permissions.** Contact upload requires `VERIFIED_CONTACTS_UPLOAD`. The
  public/read key returns `Missing permissions: VERIFIED_CONTACTS_UPLOAD`.
- **`createOrder` input is the _live_ shape** (`buyer`, `domains`, `registrarIanaId`,
  `selectedPaymentNetworkId`, `selectedPaymentTokenAddress`, `registrantHandle`),
  which differs from older source that used `networkId` / `paymentToken`.
- **The voucher is the source of truth** for what to pay: its `token` (zero address
  ⇒ native ETH) and `amount` (token base units) drive the on-chain call. USDTEST
  `amount` maps 1:1 to the USD price (e.g. `$12.49` → `12493989`).
- **Voucher expiry** is ~24h; the script aborts if expired — just re-run.
- This script performs real on-chain transactions on devnet. The contact data is
  placeholder; supply real `REGISTRANT_*` values for anything beyond testing.
