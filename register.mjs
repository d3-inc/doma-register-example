#!/usr/bin/env node
/**
 * Standalone Doma Protocol domain registration + renewal (devnet/testnet).
 *
 * Mirrors the doma-app "search -> register" flow as a plain Node.js script.
 * Deps: `viem` (chain calls), `graphql-request` (API calls).
 *
 * Register flow:
 *   1. availableDomains(name)               -> available? + USD price
 *   2. domainPricing(domains, REGISTRATION) -> registrar + price + term limits
 *   3. contact upload -> registrantHandle
 *        - default: email verification -> uploadRegistrantContacts
 *        - VERIFIED_CONTACTS_UPLOAD=true: uploadVerifiedRegistrantContacts (privileged key)
 *   4. createOrder(...)                      -> backend-signed payment voucher
 *   5. Marketplace.pay(voucher, signature)  -> pay on-chain (native ETH or USDTEST)
 *   6. poll order(orderId)                  -> VOUCHER_SIGNED -> PAID -> COMPLETED
 *
 * Renew flow (no contact needed; you don't have to own the name to pay to renew):
 *   1. domainPricing(domains, RENEWAL)      -> registrar + renewal price
 *   2. createOrder(type: RENEWAL)           -> backend-signed payment voucher
 *   3. Marketplace.pay(voucher, signature)  -> pay on-chain
 *   4. poll order(orderId)                  -> VOUCHER_SIGNED -> PAID -> COMPLETED
 *
 * Usage:
 *   cp .env.example .env   # set DOMA_API_KEY + PRIVATE_KEY
 *   npm install
 *   node register.mjs <domain.com> [years]          # register (default)
 *   node register.mjs renew <domain.com> [years]    # renew
 */

import { createInterface } from 'node:readline/promises';
import { GraphQLClient, gql } from 'graphql-request';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

try {
  process.loadEnvFile(); // load ./.env (ignored if absent)
} catch {}

// --- Config (devnet defaults; override via env / .env) ----------------------
const env = process.env;

// CLI: `node register.mjs [register|renew] <domain.com> [years]` (default register).
const ARGV = process.argv.slice(2);
const operation = ['register', 'renew'].includes((ARGV[0] || '').toLowerCase())
  ? ARGV.shift().toLowerCase()
  : 'register';

const CONFIG = {
  apiUrl: env.DOMA_API_URL || 'https://api-testnet.doma.xyz/graphql',
  apiKey: env.DOMA_API_KEY || '',
  rpcUrl: env.DOMA_RPC_URL || 'https://rpc-testnet.doma.xyz',
  chainId: Number(env.DOMA_CHAIN_ID || 97476),
  explorer: env.DOMA_EXPLORER || 'https://explorer-testnet.doma.xyz',
  privateKey: env.PRIVATE_KEY || '',
  registrarIanaId: Number(env.REGISTRAR_IANA_ID || 3784),
  operation, // 'register' | 'renew'
  orderType: operation === 'renew' ? 'RENEWAL' : 'REGISTRATION',
  domain: (ARGV[0] || env.DOMAIN || '').trim().toLowerCase(),
  years: Number(env.YEARS || ARGV[1] || 1),
  // 'usdtest' (mock USDC, amount == USD price) or 'native' (ETH)
  payment: (env.PAYMENT || 'usdtest').toLowerCase(),
  usdtestAddress: getAddress(env.USDTEST_ADDRESS || '0x8725f6FDF6E240C303B4e7A60AD13267Fa04d55C'),
  // With a key that has the VERIFIED_CONTACTS_UPLOAD permission, skip Doma's
  // email verification and upload a contact you've already verified yourself.
  verifiedUpload: ['1', 'true', 'yes'].includes((env.VERIFIED_CONTACTS_UPLOAD || '').toLowerCase()),
};

const NETWORK_ID = `eip155:${CONFIG.chainId}`;
const POLL_INTERVAL_MS = 5_000;
const POLL_TIMEOUT_MS = 180_000;

// WHOIS registrant contact (devnet placeholders; override via REGISTRANT_* env).
const CONTACT = {
  name: env.REGISTRANT_NAME || 'Doma Devnet Tester',
  email: env.REGISTRANT_EMAIL || 'devnet-tester@example.com',
  phone: env.REGISTRANT_PHONE || '+1.2025550100',
  street: env.REGISTRANT_STREET || '123 Test Street',
  city: env.REGISTRANT_CITY || 'San Francisco',
  state: env.REGISTRANT_STATE || 'CA',
  postalCode: env.REGISTRANT_POSTAL || '94105',
  countryCode: env.REGISTRANT_COUNTRY || 'US',
};

// Marketplace.pay() — tuple field order matters.
const MARKETPLACE_ABI = parseAbi([
  'function pay((address buyer, address token, uint256 amount, uint256 voucherExpiration, string paymentId, string orderId) voucher, bytes signature) payable',
]);

const client = new GraphQLClient(CONFIG.apiUrl, { headers: { 'api-key': CONFIG.apiKey } });
const log = console.log;
let stepNum = 0;
const step = (msg) => log(`${++stepNum}. ${msg}`); // numbers the top-level steps in order
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => {
  console.error(`Error: ${msg}`);
  process.exit(1);
};

// --- GraphQL operations -----------------------------------------------------
const Q_AVAILABLE = gql`
  query AvailableDomains($name: String!) {
    availableDomains(name: $name, take: 20) {
      items { fullName status price }
    }
  }
`;

const Q_PRICING = gql`
  query DomainPricing($domains: [String!]!, $operation: QuoteOperation) {
    domainPricing(domains: $domains, operation: $operation) {
      registrars { registrarIanaId registrarName available minYears maxYears registerPrice renewalPrice }
    }
  }
`;

const M_INIT_EMAIL = gql`
  mutation InitEmail($email: String!) {
    initiateEmailVerification(email: $email)
  }
`;

const M_COMPLETE_EMAIL = gql`
  mutation CompleteEmail($email: String!, $code: String!) {
    completeEmailVerification(email: $email, code: $code)
  }
`;

const M_UPLOAD_CONTACT = gql`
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
      proofOfContactsVoucher { registrantHandle }
    }
  }
`;

// Privileged alternative to M_UPLOAD_CONTACT: needs the VERIFIED_CONTACTS_UPLOAD
// permission and no email proof — you attest the contact is already verified.
const M_UPLOAD_VERIFIED_CONTACT = gql`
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
      proofOfContactsVoucher { registrantHandle }
    }
  }
`;

const M_CREATE_ORDER = gql`
  mutation CreateOrder($input: CreateOrderInput!) {
    createOrder(input: $input) {
      __typename
      ... on CreateOrderSuccess { orderId voucher signature paymentContractAddress }
      ... on CreateOrderValidationError { errors { domain reason } }
    }
  }
`;

const Q_ORDER = gql`
  query Order($orderId: String!) {
    order(orderId: $orderId) {
      status
      items { failureReason }
    }
  }
`;

// --- Steps ------------------------------------------------------------------
async function checkAvailability() {
  const { availableDomains } = await client.request(Q_AVAILABLE, { name: CONFIG.domain.split('.')[0] });
  const match = availableDomains.items.find((d) => d.fullName.toLowerCase() === CONFIG.domain);
  if (!match) fail(`${CONFIG.domain} was not returned by availableDomains`);
  if (match.status !== 'AVAILABLE') fail(`${CONFIG.domain} is not available (${match.status})`);
  step(`${CONFIG.domain} is available — $${match.price}`);
}

async function resolvePricing() {
  // Same query for both operations; RENEWAL works on an already-registered name
  // (availableDomains won't list it), REGISTRATION on an available one.
  const { domainPricing } = await client.request(Q_PRICING, {
    domains: [CONFIG.domain],
    operation: CONFIG.orderType,
  });
  const registrars = domainPricing?.[0]?.registrars ?? [];
  const reg =
    registrars.find((r) => r.registrarIanaId === CONFIG.registrarIanaId && r.available) ||
    registrars.find((r) => r.available);
  if (!reg) fail(`${CONFIG.domain} is not ${CONFIG.operation === 'renew' ? 'renewable' : 'available'} via any registrar`);
  CONFIG.registrarIanaId = reg.registrarIanaId;
  CONFIG.years = Math.min(Math.max(CONFIG.years, reg.minYears), reg.maxYears);
  const price = CONFIG.operation === 'renew' ? reg.renewalPrice : reg.registerPrice;
  step(`${reg.registrarName}: $${price}/yr × ${CONFIG.years}yr (${CONFIG.operation})`);
}

async function uploadContact() {
  // ICANN registration needs a verified WHOIS contact, exchanged for a registrantHandle.

  // Option B — privileged key (VERIFIED_CONTACTS_UPLOAD): you've already verified
  // the contact's email, so upload it directly. No code prompt.
  if (CONFIG.verifiedUpload) {
    const { uploadVerifiedRegistrantContacts } = await client.request(M_UPLOAD_VERIFIED_CONTACT, {
      contact: CONTACT,
      networkId: NETWORK_ID,
      registrarIanaId: CONFIG.registrarIanaId,
    });
    const handle = uploadVerifiedRegistrantContacts.proofOfContactsVoucher.registrantHandle;
    step(`contact uploaded as pre-verified (handle ${handle})`);
    return handle;
  }

  // Option A — standard key: Doma verifies the email. Send a code, then upload
  // the contact with the returned proof to get a registrantHandle.
  await client.request(M_INIT_EMAIL, { email: CONTACT.email });
  step(`verification code emailed to ${CONTACT.email}`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const code = (await rl.question('   enter the code: ')).trim();
  rl.close();

  const { completeEmailVerification: proof } = await client.request(M_COMPLETE_EMAIL, {
    email: CONTACT.email,
    code,
  });
  const { uploadRegistrantContacts } = await client.request(M_UPLOAD_CONTACT, {
    contact: CONTACT,
    emailVerificationProof: proof,
    networkId: NETWORK_ID,
    registrarIanaId: CONFIG.registrarIanaId,
  });
  const handle = uploadRegistrantContacts.proofOfContactsVoucher.registrantHandle;
  log(`   contact verified (handle ${handle})`);
  return handle;
}

async function createOrder(registrantHandle, buyer) {
  const input = {
    buyer: `${NETWORK_ID}:${buyer}`,
    domains: [{ domain: CONFIG.domain, type: CONFIG.orderType, years: CONFIG.years }],
    registrarIanaId: CONFIG.registrarIanaId,
    selectedPaymentNetworkId: NETWORK_ID,
  };
  // Registrations/transfers need a registrant handle; renewals don't.
  if (registrantHandle) input.registrantHandle = registrantHandle;
  if (CONFIG.payment === 'usdtest') input.selectedPaymentTokenAddress = CONFIG.usdtestAddress;

  const { createOrder: order } = await client.request(M_CREATE_ORDER, { input });
  if (order.__typename === 'CreateOrderValidationError') {
    fail(`order rejected: ${order.errors.map((e) => `${e.domain}: ${e.reason}`).join('; ')}`);
  }
  const voucher = JSON.parse(order.voucher);
  const isNative = getAddress(voucher.token) === zeroAddress;
  const amount = isNative
    ? `${formatEther(BigInt(voucher.amount))} ETH`
    : `${formatUnits(BigInt(voucher.amount), 6)} USDTEST`;
  step(`order ${order.orderId} — pay ${amount}`);
  return order;
}

async function pay(order, { account, publicClient, walletClient }) {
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

  const send = async (params) => {
    const { request } = await publicClient.simulateContract({ account, ...params });
    const hash = await walletClient.writeContract(request);
    await publicClient.waitForTransactionReceipt({ hash });
    return hash;
  };

  // ERC-20 needs an allowance for the Marketplace to pull `amount`; native does not.
  if (!isNative) {
    const hash = await send({ address: token, abi: erc20Abi, functionName: 'approve', args: [marketplace, amount] });
    log(`   approved — ${CONFIG.explorer}/tx/${hash}`);
  }

  const hash = await send({
    address: marketplace,
    abi: MARKETPLACE_ABI,
    functionName: 'pay',
    args: [voucherStruct, order.signature],
    value: isNative ? amount : 0n,
  });
  step(`paid — ${CONFIG.explorer}/tx/${hash}`);
}

async function pollOrder(orderId) {
  step(`finalizing…`);
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let last = '';
  while (Date.now() < deadline) {
    const { order } = await client.request(Q_ORDER, { orderId });
    if (order.status !== last) {
      log(`   ${order.status}`);
      last = order.status;
    }
    if (order.status === 'COMPLETED') return log(`\nDone 🎉  ${CONFIG.explorer}`);
    if (['PARTIALLY_COMPLETED', 'FAILED'].includes(order.status)) {
      const reasons = order.items.map((i) => i.failureReason).filter(Boolean).join('; ');
      fail(`order ${order.status}${reasons ? ` — ${reasons}` : ''}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  fail(`timed out after ${POLL_TIMEOUT_MS / 1000}s — re-check with order(orderId: "${orderId}")`);
}

// --- Main -------------------------------------------------------------------
async function main() {
  if (!CONFIG.domain) fail('usage: node register.mjs [register|renew] <domain.com> [years]');

  const account = privateKeyToAccount(
    CONFIG.privateKey.startsWith('0x') ? CONFIG.privateKey : `0x${CONFIG.privateKey}`
  );
  const chain = defineChain({
    id: CONFIG.chainId,
    name: `Doma ${CONFIG.chainId}`,
    nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [CONFIG.rpcUrl] } },
  });
  const publicClient = createPublicClient({ chain, transport: http(CONFIG.rpcUrl) });
  const walletClient = createWalletClient({ account, chain, transport: http(CONFIG.rpcUrl) });

  const verb = CONFIG.operation === 'renew' ? 'Renewing' : 'Registering';
  log(`${verb} ${CONFIG.domain} (${CONFIG.years}yr) on ${NETWORK_ID} as ${account.address}, paying with ${CONFIG.payment}\n`);

  // Renewals skip availability + contact: the name is already registered and its
  // registrant on file is unchanged, so no registrantHandle is needed.
  if (CONFIG.operation === 'renew') {
    await resolvePricing();
    const order = await createOrder(null, account.address);
    await pay(order, { account, publicClient, walletClient });
    await pollOrder(order.orderId);
    return;
  }

  await checkAvailability();
  await resolvePricing();
  const handle = await uploadContact();
  const order = await createOrder(handle, account.address);
  await pay(order, { account, publicClient, walletClient });
  await pollOrder(order.orderId);
}

main().catch((e) => fail(e.message));
