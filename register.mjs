#!/usr/bin/env node
/**
 * Standalone Doma Protocol domain registration (devnet).
 *
 * Mirrors the doma-app launchpad "search -> register" flow, but as a plain
 * Node.js script with no monorepo dependencies. Deps: `viem`, `graphql-request`.
 *
 * Flow:
 *   1. availableDomains(name)            -> is the name available + USD price
 *   2. domainPricing(domains, REGISTRATION) -> registrar, registerPrice, min/max years
 *   3. uploadVerifiedRegistrantContacts  -> registrantHandle (WHOIS contact, required for REGISTRATION)
 *   4. createOrder(...)                  -> backend-signed payment voucher + signature
 *   5. on-chain Marketplace.pay(voucher, signature) -> pay (native ETH or USDTEST)
 *   6. poll order(orderId)               -> VOUCHER_SIGNED -> PAID -> COMPLETED
 *
 * All GraphQL shapes were verified against https://api-devnet.doma.xyz/graphql.
 *
 * Usage:
 *   cp .env.example .env   # fill in DOMA_API_KEY + PRIVATE_KEY
 *   npm install
 *   node register.mjs <domain.com> [years]
 *
 * Env (see .env.example). The script auto-loads ./.env if present.
 */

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

// Load ./.env (Node 20.12+). Ignored if absent — e.g. when env is passed inline.
try {
  process.loadEnvFile();
} catch {}

// ---------------------------------------------------------------------------
// Config (devnet defaults; override via env / .env)
// ---------------------------------------------------------------------------
const env = process.env;
const CONFIG = {
  apiUrl: env.DOMA_API_URL || 'https://api-devnet.doma.xyz/graphql',
  apiKey: env.DOMA_API_KEY || '',

  rpcUrl: env.DOMA_RPC_URL || 'https://rpc-testnet.doma.xyz',
  chainId: Number(env.DOMA_CHAIN_ID || 97476),
  explorer: env.DOMA_EXPLORER || 'https://explorer-testnet.doma.xyz',

  privateKey: env.PRIVATE_KEY || '',
  registrarIanaId: Number(env.REGISTRAR_IANA_ID || 3784),

  domain: (process.argv[2] || env.DOMAIN || '').trim().toLowerCase(),
  years: Number(env.YEARS || process.argv[3] || 1),

  // 'usdtest' (mock USDC, amount == USD price) or 'native' (ETH)
  payment: (env.PAYMENT || 'usdtest').toLowerCase(),
  usdtestAddress: getAddress(env.USDTEST_ADDRESS || '0x8725f6FDF6E240C303B4e7A60AD13267Fa04d55C'),

  // Fallback only — createOrder normally returns paymentContractAddress.
  paymentContractFallback: getAddress(env.DOMA_PAYMENT_ADDRESS || '0xBBcdF0B365AF6991ec2646b663da9f20628cF014'),

  dryRun: env.DRY_RUN === 'true',
  pollTimeoutMs: Number(env.POLL_TIMEOUT_MS || 240_000),
  pollIntervalMs: Number(env.POLL_INTERVAL_MS || 5_000),
};

const NETWORK_ID = `eip155:${CONFIG.chainId}`;

// WHOIS registrant contact. Devnet placeholders; override via REGISTRANT_* env.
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
if (env.REGISTRANT_ORG) CONTACT.organization = env.REGISTRANT_ORG;

// ---------------------------------------------------------------------------
// ABIs
// ---------------------------------------------------------------------------
// Marketplace.pay() — verified against doma-contracts Marketplace.sol & the
// deployed devnet contract. Tuple field order is significant.
const MARKETPLACE_ABI = parseAbi([
  'function pay((address buyer, address token, uint256 amount, uint256 voucherExpiration, string paymentId, string orderId) voucher, bytes signature) payable',
]);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const log = (...a) => console.log(...a);
const step = (n, msg) => log(`\n\x1b[1m[${n}]\x1b[0m ${msg}`);
const ok = (msg) => log(`  \x1b[32m✓\x1b[0m ${msg}`);
const info = (msg) => log(`  • ${msg}`);
const fail = (msg) => {
  console.error(`\n\x1b[31m✗ ${msg}\x1b[0m`);
  process.exit(1);
};

// GraphQL client — sends the `api-key` header on every request and returns the
// `data` object directly (throws a ClientError, with traceId, on GraphQL errors).
const client = new GraphQLClient(CONFIG.apiUrl, { headers: { 'api-key': CONFIG.apiKey } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// GraphQL operations
// ---------------------------------------------------------------------------
const Q_AVAILABLE = gql`
  query AvailableDomains($name: String!) {
    availableDomains(name: $name, take: 20) {
      items { fullName tld status price eoi }
    }
  }
`;

const Q_PRICING = gql`
  query DomainPricing($domains: [String!]!, $operation: QuoteOperation) {
    domainPricing(domains: $domains, operation: $operation) {
      fullName
      status
      unavailableReason
      registrars { registrarIanaId registrarName available minYears maxYears registerPrice renewalPrice }
    }
  }
`;

const M_UPLOAD_CONTACT = gql`
  mutation UploadVerifiedRegistrantContacts(
    $contact: RegistrantContactInput!
    $networkId: String!
    $registrarIanaId: Int!
  ) {
    uploadVerifiedRegistrantContacts(
      contact: $contact
      networkId: $networkId
      registrarIanaId: $registrarIanaId
    ) {
      proofOfContactsVoucher { registrantHandle expiresAt }
    }
  }
`;

const M_CREATE_ORDER = gql`
  mutation CreateOrder($input: CreateOrderInput!) {
    createOrder(input: $input) {
      __typename
      ... on CreateOrderSuccess {
        orderId
        totalPayment
        status
        voucher
        signature
        paymentContractAddress
        voucherExpiresAt
        items { sld tld type paymentAmount years status }
      }
      ... on CreateOrderValidationError {
        errors { domain reason }
      }
    }
  }
`;

const Q_ORDER = gql`
  query Order($orderId: String!) {
    order(orderId: $orderId) {
      orderId status payer txHash
      items { sld tld status failureReason }
    }
  }
`;

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------
async function checkAvailability() {
  step(1, `Checking availability of ${CONFIG.domain}`);
  const sld = CONFIG.domain.split('.')[0];
  const data = await client.request(Q_AVAILABLE, { name: sld });
  const match = data.availableDomains.items.find((d) => d.fullName.toLowerCase() === CONFIG.domain);
  if (!match) {
    const sample = data.availableDomains.items.map((d) => `${d.fullName} (${d.status})`).slice(0, 6).join(', ');
    fail(`${CONFIG.domain} not returned by availableDomains. Nearby: ${sample || 'none'}`);
  }
  info(`status: ${match.status}, list price: $${match.price ?? '?'}${match.eoi ? ' (EOI)' : ''}`);
  if (match.status !== 'AVAILABLE') fail(`${CONFIG.domain} is not AVAILABLE (status: ${match.status}).`);
  ok(`${CONFIG.domain} is available`);
  return match;
}

async function fetchPricing() {
  step(2, `Fetching registration pricing`);
  try {
    const data = await client.request(Q_PRICING, { domains: [CONFIG.domain], operation: 'REGISTRATION' });
    const row = data.domainPricing?.[0];
    if (!row) return null;
    if (row.status !== 'AVAILABLE') info(`pricing status: ${row.status}${row.unavailableReason ? ` (${row.unavailableReason})` : ''}`);
    const reg =
      row.registrars.find((r) => r.registrarIanaId === CONFIG.registrarIanaId) || row.registrars.find((r) => r.available) || row.registrars[0];
    if (!reg) return null;
    info(`registrar: ${reg.registrarName} (IANA ${reg.registrarIanaId})`);
    info(`register: $${reg.registerPrice}/yr, renewal: $${reg.renewalPrice}/yr, term: ${reg.minYears}-${reg.maxYears}yr`);

    if (CONFIG.years < reg.minYears) {
      info(`requested ${CONFIG.years}yr < min ${reg.minYears}yr — bumping to ${reg.minYears}`);
      CONFIG.years = reg.minYears;
    }
    if (CONFIG.years > reg.maxYears) {
      info(`requested ${CONFIG.years}yr > max ${reg.maxYears}yr — capping to ${reg.maxYears}`);
      CONFIG.years = reg.maxYears;
    }
    ok(`estimated total: ~$${(reg.registerPrice * CONFIG.years).toFixed(2)} for ${CONFIG.years}yr`);
    return reg;
  } catch (e) {
    info(`pricing lookup skipped (${e.message})`);
    return null;
  }
}

async function uploadContact() {
  step(3, `Uploading registrant (WHOIS) contact`);
  const data = await client.request(M_UPLOAD_CONTACT, {
    contact: CONTACT,
    networkId: NETWORK_ID,
    registrarIanaId: CONFIG.registrarIanaId,
  });
  const handle = data.uploadVerifiedRegistrantContacts?.proofOfContactsVoucher?.registrantHandle;
  if (!handle) fail('No registrantHandle returned from uploadVerifiedRegistrantContacts.');
  ok(`registrantHandle: ${handle} (contact: ${CONTACT.name} <${CONTACT.email}>)`);
  return handle;
}

async function createOrder(registrantHandle, buyerAddress) {
  step(4, `Creating order (signed payment voucher)`);
  const input = {
    buyer: `${NETWORK_ID}:${buyerAddress}`,
    domains: [{ domain: CONFIG.domain, type: 'REGISTRATION', years: CONFIG.years }],
    registrarIanaId: CONFIG.registrarIanaId,
    registrantHandle,
    selectedPaymentNetworkId: NETWORK_ID,
  };
  if (CONFIG.payment === 'usdtest') input.selectedPaymentTokenAddress = CONFIG.usdtestAddress;

  const data = await client.request(M_CREATE_ORDER, { input });
  const r = data.createOrder;
  if (r.__typename === 'CreateOrderValidationError') {
    const msgs = r.errors.map((e) => `${e.domain}: ${e.reason}`).join('; ');
    fail(`Order validation failed: ${msgs}`);
  }
  ok(`order ${r.orderId} (${r.status})`);
  const voucher = JSON.parse(r.voucher);
  const isNative = getAddress(voucher.token) === zeroAddress;
  info(`pay ${isNative ? `${formatEther(BigInt(voucher.amount))} ETH (native)` : `${formatUnits(BigInt(voucher.amount), 6)} USDTEST`}`);
  info(`payment contract: ${r.paymentContractAddress || CONFIG.paymentContractFallback}`);
  info(`voucher expires: ${r.voucherExpiresAt}`);
  return r;
}

function buildClients() {
  const account = privateKeyToAccount(CONFIG.privateKey.startsWith('0x') ? CONFIG.privateKey : `0x${CONFIG.privateKey}`);
  const chain = defineChain({
    id: CONFIG.chainId,
    name: `Doma (${CONFIG.chainId})`,
    nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [CONFIG.rpcUrl] } },
  });
  const publicClient = createPublicClient({ chain, transport: http(CONFIG.rpcUrl) });
  const walletClient = createWalletClient({ account, chain, transport: http(CONFIG.rpcUrl) });
  return { account, publicClient, walletClient };
}

async function payOnChain(order, clients) {
  step(5, `Paying on-chain`);
  const { account, publicClient, walletClient } = clients;
  const voucher = JSON.parse(order.voucher);

  const paymentContract = getAddress(order.paymentContractAddress || CONFIG.paymentContractFallback);
  const token = getAddress(voucher.token);
  const amount = BigInt(voucher.amount);
  const isNative = token === zeroAddress;

  const voucherStruct = {
    buyer: getAddress(voucher.buyer),
    token,
    amount,
    voucherExpiration: BigInt(voucher.voucherExpiration),
    paymentId: voucher.paymentId,
    orderId: voucher.orderId,
  };

  info(`wallet ${account.address}`);

  // --- ERC20 path: approve the Marketplace to pull `amount` ---
  if (!isNative) {
    const allowance = await publicClient.readContract({
      address: token, abi: erc20Abi, functionName: 'allowance', args: [account.address, paymentContract],
    });
    if (allowance < amount) {
      info(`approving ${formatUnits(amount, 6)} USDTEST to ${paymentContract}…`);
      const { request } = await publicClient.simulateContract({
        account, address: token, abi: erc20Abi, functionName: 'approve', args: [paymentContract, amount],
      });
      const hash = await walletClient.writeContract(request);
      await publicClient.waitForTransactionReceipt({ hash });
      ok(`approve: ${CONFIG.explorer}/tx/${hash}`);
    } else {
      info(`existing allowance sufficient`);
    }
  }

  // --- pay() ---
  info(`calling Marketplace.pay() on ${paymentContract}…`);
  const { request } = await publicClient.simulateContract({
    account,
    address: paymentContract,
    abi: MARKETPLACE_ABI,
    functionName: 'pay',
    args: [voucherStruct, order.signature],
    value: isNative ? amount : 0n,
  });
  const hash = await walletClient.writeContract(request);
  info(`tx submitted: ${hash}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') fail(`Payment tx reverted: ${CONFIG.explorer}/tx/${hash}`);
  ok(`paid: ${CONFIG.explorer}/tx/${hash}`);
  return hash;
}

async function pollOrder(orderId) {
  step(6, `Waiting for registration to finalize`);
  const deadline = Date.now() + CONFIG.pollTimeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const { order } = await client.request(Q_ORDER, { orderId });
    const itemStatuses = order.items.map((i) => `${i.sld}.${i.tld}:${i.status}`).join(', ');
    const line = `${order.status} [${itemStatuses}]`;
    if (line !== last) {
      info(line);
      last = line;
    }
    if (['COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED'].includes(order.status)) {
      if (order.status === 'COMPLETED') ok(`registration COMPLETED 🎉`);
      else {
        const reasons = order.items.filter((i) => i.failureReason).map((i) => `${i.sld}.${i.tld}: ${i.failureReason}`).join('; ');
        log(`  \x1b[33m! order ${order.status}${reasons ? ` — ${reasons}` : ''}\x1b[0m`);
      }
      return order;
    }
    await sleep(CONFIG.pollIntervalMs);
  }
  info(`still processing after ${CONFIG.pollTimeoutMs / 1000}s — check later: order(orderId: "${orderId}")`);
  return null;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  if (!CONFIG.domain) fail('Usage: node register.mjs <domain.com> [years]');
  log(`\x1b[1mDoma domain registration\x1b[0m — ${CONFIG.domain} (${CONFIG.years}yr) on ${NETWORK_ID}`);
  log(`API: ${CONFIG.apiUrl} | RPC: ${CONFIG.rpcUrl} | pay: ${CONFIG.payment}${CONFIG.dryRun ? ' | DRY_RUN' : ''}`);

  const { account, publicClient, walletClient } = buildClients();

  await checkAvailability();
  await fetchPricing();
  const registrantHandle = await uploadContact();
  const order = await createOrder(registrantHandle, account.address);

  if (CONFIG.dryRun) {
    step(5, 'DRY_RUN — skipping on-chain payment');
    info('Order + signed voucher created. To complete, re-run without DRY_RUN=true.');
    info(`orderId: ${order.orderId}`);
    log('\n\x1b[32mDry run complete.\x1b[0m');
    return;
  }

  await payOnChain(order, { account, publicClient, walletClient });
  await pollOrder(order.orderId);

  log(`\nDone. View the name: ${CONFIG.explorer}`);
}

main().catch((e) => fail(e.stack || e.message));
