/**
 * Refreshes public/data/ktv2-history.json: every Staked, Withdrew, Gave and Rwd event of each
 * Burn Bank in src/config/burnBanks.ts. The site loads this file, so visitors' browsers only
 * fetch blocks newer than it. .github/workflows/update-history.yml runs it monthly and commits
 * the file; to run it by hand:
 *
 *   npm run update-history
 *
 * Only blocks newer than the current file are fetched. Uses a free public RPC by default;
 * set RPC_URL to use another endpoint (it must allow 10,000 blocks per eth_getLogs request).
 * The file is only written if the events add up to the contracts' own totals.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { createPublicClient, decodeEventLog, http, numberToHex, parseAbiItem, toEventSelector } from 'viem';
import { mainnet } from 'viem/chains';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = resolve(ROOT, 'public/data/ktv2-history.json');
const RPC_URL = process.env.RPC_URL || 'https://rpc.mevblocker.io';
const CHUNK_BLOCKS = 10_000n;
const SAFE_BLOCK_LAG = 12n; // same as src/config/rpcLimits.ts

// Same as src/services/ktv2Service.ts (the contract does not index these arguments)
const EVENTS = [
  parseAbiItem('event Staked(address user, uint256 amount)'),
  parseAbiItem('event Withdrew(address user, uint256 amount)'),
  parseAbiItem('event Gave(address user, uint256 amount)'),
  parseAbiItem('event Rwd(address user, uint256 amount)'),
];
const TOPICS = EVENTS.map((event) => toEventSelector(event));
const KINDS = { Staked: 'S', Withdrew: 'W', Gave: 'G', Rwd: 'R' };

const TOTALS_ABI = ['totalStk', 'totalGvn', 'totalBurned'].map((name) => ({
  type: 'function',
  name,
  inputs: [],
  outputs: [{ name: '', type: 'uint256' }],
  stateMutability: 'view',
}));

/**
 * Checks the events against the contract's own counters at the same block, so a wrong answer
 * from the RPC is never saved. In the contract, every donation adds to totalGvn, and stakes minus
 * withdrawals equal totalStk plus what give() has burned from the pool (totalBurned).
 */
const checkTotals = async (client, id, bank, blockNumber) => {
  const read = (functionName) => client.readContract({ address: bank.address, abi: TOTALS_ABI, functionName, blockNumber });
  const [totalStk, totalGvn, totalBurned] = await Promise.all([read('totalStk'), read('totalGvn'), read('totalBurned')]);

  let staked = 0n;
  let given = 0n;
  for (const [, , kind, , amount] of bank.events) {
    if (kind === 'S') staked += BigInt(amount);
    else if (kind === 'W') staked -= BigInt(amount);
    else if (kind === 'G') given += BigInt(amount);
  }
  if (given !== totalGvn) {
    throw new Error(`${id}: donations in the events (${given}) don't match the contract's totalGvn (${totalGvn})`);
  }
  if (staked !== totalStk + totalBurned) {
    throw new Error(`${id}: stakes minus withdrawals (${staked}) don't match totalStk + totalBurned (${totalStk + totalBurned})`);
  }
};

/** Loads BURN_BANKS from the TypeScript config through Vite, so the bank list lives in one place. */
const loadBanks = async () => {
  const vite = await createServer({
    root: ROOT,
    configFile: false,
    logLevel: 'error',
    appType: 'custom',
    // No file watching or dependency scanning: only one module is loaded, then the server closes
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, entries: [] },
  });
  try {
    const { BURN_BANKS } = await vite.ssrLoadModule('/src/config/burnBanks.ts');
    return BURN_BANKS.filter((bank) => bank.ktv2Address && bank.ktv2StartBlock);
  } finally {
    await vite.close();
  }
};

const readExisting = async () => {
  try {
    const snapshot = JSON.parse(await readFile(OUTPUT, 'utf8'));
    return snapshot.version === 1 ? snapshot : null;
  } catch {
    return null;
  }
};

/** One event per line, so updates show up as small diffs. */
const serialize = (banks) => {
  const ids = Object.keys(banks);
  const lines = ['{', '  "version": 1,', `  "generatedAt": "${new Date().toISOString()}",`, '  "banks": {'];
  ids.forEach((id, i) => {
    const { address, toBlock, events } = banks[id];
    lines.push(`    "${id}": {`, `      "address": "${address}",`, `      "toBlock": ${toBlock},`, '      "events": [');
    events.forEach((row, j) => lines.push(`        ${JSON.stringify(row)}${j < events.length - 1 ? ',' : ''}`));
    lines.push('      ]', `    }${i < ids.length - 1 ? ',' : ''}`);
  });
  lines.push('  }', '}', '');
  return lines.join('\n');
};

const main = async () => {
  const banks = await loadBanks();
  if (banks.length === 0) throw new Error('No bank with ktv2Address and ktv2StartBlock in src/config/burnBanks.ts');

  const existing = await readExisting();
  const client = createPublicClient({
    chain: mainnet,
    // Public RPCs sometimes leave a request hanging; a short timeout and a retry is faster than waiting
    transport: http(RPC_URL, { retryCount: 6, retryDelay: 500, timeout: 10_000 }),
  });
  const target = (await client.getBlockNumber()) - SAFE_BLOCK_LAG;

  // Per bank: keep what the file already has (if it is for the same contract), else start at the bank's first block
  const state = {};
  const idByAddress = new Map();
  for (const bank of banks) {
    const address = bank.ktv2Address.toLowerCase();
    const previous = existing?.banks?.[bank.id];
    state[bank.id] =
      previous?.address === address ? previous : { address, toBlock: bank.ktv2StartBlock - 1, events: [] };
    idByAddress.set(address, bank.id);
  }

  const blockTimes = new Map();
  const blockTime = async (block) => {
    if (!blockTimes.has(block)) {
      const { timestamp } = await client.getBlock({ blockNumber: BigInt(block) });
      blockTimes.set(block, Number(timestamp));
    }
    return blockTimes.get(block);
  };

  const from = BigInt(Math.min(...Object.values(state).map((bank) => bank.toBlock))) + 1n;
  console.log(`Fetching blocks ${from} to ${target} from ${RPC_URL}`);
  let added = 0;
  let requests = 0;

  for (let start = from; start <= target; start += CHUNK_BLOCKS) {
    const end = start + CHUNK_BLOCKS - 1n < target ? start + CHUNK_BLOCKS - 1n : target;
    const logs = await client.request({
      method: 'eth_getLogs',
      params: [{ address: [...idByAddress.keys()], topics: [TOPICS], fromBlock: numberToHex(start), toBlock: numberToHex(end) }],
    });
    requests++;

    for (const log of logs) {
      const bank = state[idByAddress.get(log.address.toLowerCase())];
      const block = Number(log.blockNumber);
      if (!bank || log.removed || block <= bank.toBlock) continue;
      // Every log matched one of our event topics, so a decode failure means EVENTS no longer fits the contract
      const { eventName, args } = decodeEventLog({ abi: EVENTS, topics: log.topics, data: log.data });
      const row = [block, Number(log.logIndex), KINDS[eventName], args.user.toLowerCase(), args.amount.toString()];
      if (eventName === 'Rwd') row.push(log.transactionHash, await blockTime(block));
      bank.events.push(row);
      added++;
    }
    if (requests % 25 === 0) console.log(`  ${end - from + 1n} of ${target - from + 1n} blocks`);
  }

  for (const [id, bank] of Object.entries(state)) {
    bank.toBlock = Math.max(bank.toBlock, Number(target));
    bank.events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    await checkTotals(client, id, bank, target);
  }
  console.log('Totals match the contracts.');

  await mkdir(dirname(OUTPUT), { recursive: true });
  await writeFile(OUTPUT, serialize(state));

  const total = Object.values(state).reduce((sum, bank) => sum + bank.events.length, 0);
  console.log(`Done: ${added} new events (${total} total) in ${requests} requests, up to block ${target}.`);
  console.log(`Wrote ${OUTPUT}`);
};

main().catch((error) => {
  console.error('update-history failed; the existing file was left unchanged.');
  console.error(error);
  process.exit(1);
});
