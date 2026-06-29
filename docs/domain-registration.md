# Domain Registration

This guide walks through registering a **brand-new domain** as a tokenized name on Doma, end to end, using the Doma API plus a single on-chain payment.

{% hint style="info" %}
**Register vs. tokenize.** Use this guide to register a domain you don't own yet (primary registration through a Doma-integrated registrar). If you already own a domain and want to bring it on-chain, see [How to tokenize a domain](../getting-started.md) instead.
{% endhint %}

## How it works

Registration is split into an **off-chain** half (the Doma GraphQL API) and an **on-chain** half (the Marketplace payment contract), tied together by a backend-signed *payment voucher*:

1. **Search & price** the name (`availableDomains`, `domainPricing`).
2. **Get a `registrantHandle`** by uploading WHOIS contact details — either through Doma's email verification or, with a privileged key, a pre-verified upload (ICANN requires verified WHOIS contacts).
3. **Create an order** (`createOrder`) — Doma prices it and returns a **signed payment voucher**.
4. **Pay on-chain** by calling `pay(voucher, signature)` on the Marketplace contract.
5. **Track the order** until it completes and the name token is minted to your wallet.

{% hint style="info" %}
You never sign EIP-712 data yourself. Doma signs the payment voucher; your wallet only submits the on-chain payment. The voucher returned by `createOrder` is the source of truth for what to pay (token + amount) and where (`paymentContractAddress`).
{% endhint %}

{% hint style="success" %}
**Full example.** A complete, runnable Node.js implementation of this guide — `viem` + `graphql-request`, single file — is on GitHub: [**doma-register-example**](https://github.com/d3-inc/doma-register-example). It uses the email-verification path ([Option A](#option-a-email-verification-standard-key)).
{% endhint %}

## Prerequisites

* **An API key** — create a testnet key at [app-testnet.doma.xyz/account/developers](https://app-testnet.doma.xyz/account/developers) (or a mainnet key at [app.doma.xyz/account/developers](https://app.doma.xyz/account/developers)) and send it in the `Api-Key` header on every request.
* **A funded EVM wallet** — it receives the name token and pays. Fund it with a little native ETH for gas, plus the registration fee in your chosen payment currency (USDC or native ETH).
* **An email address you can access** *(Option A only)* — Doma emails a verification code to the registrant. Not needed if you use a privileged key for pre-verified uploads ([Option B](#option-b-pre-verified-upload-privileged-key)).

### Network details

|              | Testnet                              | Mainnet                       |
| ------------ | ------------------------------------ | ----------------------------- |
| GraphQL API  | `https://api-testnet.doma.xyz/graphql` | `https://api.doma.xyz/graphql` |
| Chain ID     | `97476`                              | `97477`                       |
| CAIP-2       | `eip155:97476`                       | `eip155:97477`                |
| RPC          | `https://rpc-testnet.doma.xyz`         | `https://rpc.doma.xyz`          |
| Explorer     | `https://explorer-testnet.doma.xyz`    | `https://explorer.doma.xyz`     |
| Native token | ETH                                  | ETH                           |

All examples below use **testnet**. Every API request is a `POST` to the GraphQL endpoint with your key:

```bash
curl https://api-testnet.doma.xyz/graphql \
  -H 'Content-Type: application/json' \
  -H 'Api-Key: <YOUR_API_KEY>' \
  -d '{"query": "...", "variables": { }}'
```

{% hint style="warning" %}
API keys are per-network. A testnet key won't work against mainnet and vice-versa. Requests are rate-limited to 10/second.
{% endhint %}

## Step 1 — Check availability and price

Search for the name and confirm it's available:

```graphql
query AvailableDomains($name: String!) {
  availableDomains(name: $name, take: 10) {
    items {
      fullName   # e.g. "myname.com"
      tld        # "com"
      status     # AVAILABLE | OWNED | UNAVAILABLE
      price      # list price in USD
    }
  }
}
```

Then fetch the registration quote, which also tells you the registrar and the allowed term length:

```graphql
query DomainPricing($domains: [String!]!, $operation: QuoteOperation) {
  domainPricing(domains: $domains, operation: $operation) {
    fullName
    status
    registrars {
      registrarIanaId   # use this in createOrder
      registrarName
      available
      minYears
      maxYears
      registerPrice     # USD / year
      renewalPrice
    }
  }
}
```

Call it with `operation: REGISTRATION`. Pick a `registrarIanaId` from the returned `registrars` and choose a term between `minYears` and `maxYears`.

## Step 2 — Verify contact details and get a registrant handle

ICANN requires verified WHOIS contact details for every registration. You upload a contact and receive a **`registrantHandle`** (inside a signed *proof-of-contacts voucher*) that `createOrder` consumes in the next step.

There are two ways to get a handle. Pick based on your API key:

|                      | **Option A — Email verification**          | **Option B — Pre-verified upload**                                |
| -------------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| API key permission   | `SUBGRAPH` (standard)                      | `SUBGRAPH` + `VERIFIED_CONTACTS_UPLOAD`                           |
| Email round-trip     | Yes — Doma emails a code to the registrant | No                                                                |
| Who verifies the email | Doma                                     | You (the integrating registrar/partner)                           |
| Best for             | Apps registering on behalf of end users    | Registrars/partners who already collect and verify contact details |

Both options return the same shape — a `proofOfContactsVoucher` containing a `registrantHandle`. Save it for [Step 3](#step-3-create-the-order).

### Option A — Email verification (standard key)

Use this when you want Doma to verify the registrant's email. First send a verification code:

```graphql
mutation InitEmail($email: String!) {
  initiateEmailVerification(email: $email)
}
```

The registrant receives a 6-character code (valid 10 minutes). Submit it to get a verification **proof** (a token valid ~30 days):

```graphql
mutation CompleteEmail($email: String!, $code: String!) {
  completeEmailVerification(email: $email, code: $code)
}
```

Then upload the WHOIS contact together with the proof to receive the handle:

```graphql
mutation UploadContact(
  $contact: RegistrantContactInput!
  $emailVerificationProof: String!
  $networkId: String!
  $registrarIanaId: Int!
) {
  uploadRegistrantContacts(
    contact: $contact
    emailVerificationProof: $emailVerificationProof
    networkId: $networkId
    registrarIanaId: $registrarIanaId
  ) {
    proofOfContactsVoucher {
      registrantHandle
    }
  }
}
```

Example variables (the `contact.email` **must** match the address you verified):

```json
{
  "contact": {
    "name": "Ada Lovelace",
    "email": "ada@example.com",
    "phone": "+1.2025550100",
    "street": "123 Main Street",
    "city": "San Francisco",
    "state": "CA",
    "postalCode": "94105",
    "countryCode": "US"
  },
  "emailVerificationProof": "<proof from completeEmailVerification>",
  "networkId": "eip155:97476",
  "registrarIanaId": 3784
}
```

### Option B — Pre-verified upload (privileged key)

If you're an integrating registrar or partner that already collects and verifies your customers' contact details, request the `VERIFIED_CONTACTS_UPLOAD` permission on your API key and upload the contact in a single call — no email round-trip:

```graphql
mutation UploadVerifiedContact(
  $contact: RegistrantContactInput!
  $networkId: String!
  $registrarIanaId: Int!
) {
  uploadVerifiedRegistrantContacts(
    contact: $contact
    networkId: $networkId
    registrarIanaId: $registrarIanaId
  ) {
    proofOfContactsVoucher {
      registrantHandle
    }
  }
}
```

Example variables:

```json
{
  "contact": {
    "name": "Ada Lovelace",
    "email": "ada@example.com",
    "phone": "+1.2025550100",
    "street": "123 Main Street",
    "city": "San Francisco",
    "state": "CA",
    "postalCode": "94105",
    "countryCode": "US"
  },
  "networkId": "eip155:97476",
  "registrarIanaId": 3784
}
```

{% hint style="warning" %}
`uploadVerifiedRegistrantContacts` asserts that **you** have already verified the contact's email. Only request this permission if you handle that verification yourself; otherwise use Option A. The permission is granted per API key — contact the Doma team to enable it.
{% endhint %}

## Step 3 — Create the order

Create the order. Doma prices the registration and returns a **signed payment voucher**.

```graphql
mutation CreateOrder($input: CreateOrderInput!) {
  createOrder(input: $input) {
    __typename
    ... on CreateOrderSuccess {
      orderId
      totalPayment             # amount to pay, in the token's base units
      voucher                  # JSON PaymentVoucher (stringified)
      signature                # Doma's signature over the voucher
      paymentContractAddress   # the Marketplace contract to pay
      voucherExpiresAt
    }
    ... on CreateOrderValidationError {
      errors { domain reason }
    }
  }
}
```

Example `input`:

```json
{
  "input": {
    "buyer": "eip155:97476:0xYourWalletAddress",
    "domains": [{ "domain": "myname.com", "type": "REGISTRATION", "years": 1 }],
    "registrarIanaId": 3784,
    "registrantHandle": "<handle from step 2>",
    "selectedPaymentNetworkId": "eip155:97476",
    "selectedPaymentTokenAddress": "0x8725f6FDF6E240C303B4e7A60AD13267Fa04d55C"
  }
}
```

* `buyer` is a [CAIP-10](doma-network-information.md) address — the network prefix plus your wallet. It receives the name token.
* `selectedPaymentTokenAddress` selects the payment currency. Set it to the USDC token address to pay in USDC, or **omit it to pay in native ETH**.
* `selectedPaymentPrice` and `couponCode` are optional.

The `voucher` field is a JSON string with the shape:

```json
{
  "paymentId": "...",
  "orderId": "...",
  "buyer": "0x...",
  "token": "0x...",        // zero address = native ETH
  "amount": "12490000",     // base units (USDC has 6 decimals)
  "voucherExpiration": 1730000000
}
```

{% hint style="info" %}
USDC amounts map 1:1 to the USD price (`$12.49` → `12490000` at 6 decimals). Native-ETH amounts are the USD price converted at an exchange rate. The voucher is valid for ~24h — if it expires, just create a new order.
{% endhint %}

## Step 4 — Pay on-chain

Submit the voucher to the Marketplace contract returned as `paymentContractAddress`. Parse the `voucher` JSON, then:

* **Paying in an ERC-20 (e.g. USDC):** `approve` the Marketplace for `amount`, then call `pay` with `msg.value = 0`.
* **Paying in native ETH** (voucher `token` is the zero address): call `pay` with `msg.value = amount`.

Using [viem](https://viem.sh):

```javascript
import { createWalletClient, createPublicClient, http, parseAbi, getAddress, zeroAddress, erc20Abi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const MARKETPLACE_ABI = parseAbi([
  'function pay((address buyer, address token, uint256 amount, uint256 voucherExpiration, string paymentId, string orderId) voucher, bytes signature) payable',
]);

const voucher = JSON.parse(order.voucher);
const token = getAddress(voucher.token);
const amount = BigInt(voucher.amount);
const isNative = token === zeroAddress;
const marketplace = getAddress(order.paymentContractAddress);

const voucherStruct = {
  buyer: getAddress(voucher.buyer),
  token,
  amount,
  voucherExpiration: BigInt(voucher.voucherExpiration),
  paymentId: voucher.paymentId,
  orderId: voucher.orderId,
};

// ERC-20 only: approve the Marketplace to pull `amount`.
if (!isNative) {
  const { request } = await publicClient.simulateContract({
    account, address: token, abi: erc20Abi, functionName: 'approve', args: [marketplace, amount],
  });
  await walletClient.writeContract(request);
}

// Pay.
const { request } = await publicClient.simulateContract({
  account,
  address: marketplace,
  abi: MARKETPLACE_ABI,
  functionName: 'pay',
  args: [voucherStruct, order.signature],
  value: isNative ? amount : 0n,
});
const txHash = await walletClient.writeContract(request);
```

## Step 5 — Track the order to completion

Once payment is observed on-chain, the order advances from `VOUCHER_SIGNED` → `PAID` → `COMPLETED`. Poll the order until it settles:

```graphql
query Order($orderId: String!) {
  order(orderId: $orderId) {
    status   # VOUCHER_SIGNED | PAID | COMPLETED | PARTIALLY_COMPLETED | FAILED
    items { sld tld status failureReason }
  }
}
```

When `status` is `COMPLETED`, the name token has been minted to the `buyer` wallet. You can view it on the [block explorer](https://explorer-testnet.doma.xyz) or query it via the [Doma Multi-Chain Subgraph](doma-multi-chain-subgraph.md).

## Renewing a domain

Renewing an existing name reuses the same **order → pay → track** machinery, with two simplifications:

* **No contact step.** The registrant on file at the registry is unchanged, so renewals need no email verification and no `registrantHandle`.
* **No availability search.** The name is already registered, so skip `availableDomains` and price it directly with a `RENEWAL` quote.

{% hint style="info" %}
You don't have to own the name to renew it — anyone can pay to extend a registration. The buyer wallet is just the payer; the renewal extends the existing registration without changing its registrant.
{% endhint %}

### 1. Get the renewal quote

```graphql
query RenewalPricing($domains: [String!]!) {
  domainPricing(domains: $domains, operation: RENEWAL) {
    fullName
    registrars {
      registrarIanaId
      available        # true if the name can be renewed
      minYears
      maxYears
      renewalPrice     # USD / year
    }
  }
}
```

### 2. Create the order

Identical to [Step 3](#step-3-create-the-order), but set the item `type` to `RENEWAL` and omit `registrantHandle`:

```json
{
  "input": {
    "buyer": "eip155:97476:0xYourWalletAddress",
    "domains": [{ "domain": "myname.com", "type": "RENEWAL", "years": 1 }],
    "registrarIanaId": 3784,
    "selectedPaymentNetworkId": "eip155:97476",
    "selectedPaymentTokenAddress": "0x8725f6FDF6E240C303B4e7A60AD13267Fa04d55C"
  }
}
```

Choose `years` within the registrar's `minYears`–`maxYears` (some TLDs enforce a minimum renewal term).

### 3. Pay and track

Pay the returned voucher and poll the order exactly as in [Step 4](#step-4-pay-on-chain) and [Step 5](#step-5-track-the-order-to-completion). When the order reaches `COMPLETED`, the name's expiry has been extended.

## Going to mainnet

Swap the endpoint, chain, RPC, and your API key to the mainnet values in [Network details](#network-details), fund the wallet with real ETH/USDC, and use a registrant contact you control. Everything else is identical.

## Reference

* [Reference implementation: doma-register-example](https://github.com/d3-inc/doma-register-example)
* [Authentication and Rate Limits](authentication-and-rate-limits.md)
* [Doma Network Information](doma-network-information.md)
* [Doma Smart Contracts API](doma-smart-contracts-api.md)
* [Doma Multi-Chain Subgraph](doma-multi-chain-subgraph.md)
