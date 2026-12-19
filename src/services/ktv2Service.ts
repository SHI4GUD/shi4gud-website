import {
  decodeEventLog,
  formatEther,
  formatUnits,
  parseAbiItem,
  toEventSelector,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { getViemClient } from '../config/rpcProvider';
import { GETLOGS_MAX_BLOCKS, SAFE_BLOCK_LAG, estimateBlockTimeMs } from '../config/rpcLimits';
import { BurnBank, TopStaker, TopDonor, Winner, Ktv2Stats, Ktv2Data } from '../types/types';
import { resolveEnsNames } from './ensService';
import { fetchLogs, type RawLog } from './logFetcher';

// Chainlink ETH/USD price feed
const WETH_USD_CHAINLINK_ADDRESS = '0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419' as const;

// Ktv2 Contract Events (the contract does not index these arguments; both are in the log data)
const STAKED_EVENT = parseAbiItem('event Staked(address user, uint256 amount)');
const WITHDREW_EVENT = parseAbiItem('event Withdrew(address user, uint256 amount)');
const GAVE_EVENT = parseAbiItem('event Gave(address user, uint256 amount)');
const RWD_EVENT = parseAbiItem('event Rwd(address user, uint256 amount)');
const KTV2_EVENTS = [STAKED_EVENT, WITHDREW_EVENT, GAVE_EVENT, RWD_EVENT] as const;
const KTV2_EVENT_TOPICS = KTV2_EVENTS.map((event) => toEventSelector(event));

// Ktv2 Contract ABI (view functions only)
const KTV2_ABI = [
  {
    inputs: [],
    name: 'totalStk',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'totalGvn',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'totalBurned',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'epochInterval',
    outputs: [{ name: '', type: 'uint16' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'startBlock',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'dest',
    outputs: [{ name: '', type: 'address' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

// Cache keys for localStorage
const CACHE_KEY_PREFIX = 'ktv2_cache_';
const STATS_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes
const ETH_PRICE_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes

interface CachedData<T> {
  data: T;
  timestamp: number;
  lastBlock: number;
}

const getCacheKey = (tokenId: string, type: string) => `${CACHE_KEY_PREFIX}${tokenId}_${type}`;

const getFromCache = <T>(tokenId: string, type: string, maxAge: number): CachedData<T> | null => {
  try {
    const cached = localStorage.getItem(getCacheKey(tokenId, type));
    if (!cached) return null;

    const parsed: CachedData<T> = JSON.parse(cached);
    if (Date.now() - parsed.timestamp > maxAge) return null;

    return parsed;
  } catch {
    return null;
  }
};

const setCache = <T>(tokenId: string, type: string, data: T, lastBlock: number) => {
  try {
    const cacheData: CachedData<T> = {
      data,
      timestamp: Date.now(),
      lastBlock,
    };
    localStorage.setItem(getCacheKey(tokenId, type), JSON.stringify(cacheData));
  } catch {
    // localStorage might be full, ignore
  }
};

// ---------------------------------------------------------------------------
// Event history (stakers, donors, winners)
//
// Built from every Staked/Withdrew/Gave/Rwd event since the bank started. Old events come
// from a snapshot file shipped with the site (`npm run update-history` refreshes it);
// each browser then fetches only newer blocks and saves the totals in localStorage.
// ---------------------------------------------------------------------------

const HISTORY_SNAPSHOT_URL = '/data/ktv2-history.json';
const HISTORY_KEY_PREFIX = 'ktv2_history_v1_';
/** How often to look for new events. */
const HISTORY_CHECK_INTERVAL = 15 * 60 * 1000; // 15 minutes
const MAX_STORED_WINNERS = 50;

/** S = Staked, W = Withdrew, G = Gave (donation), R = Rwd (epoch winner's reward) */
type EventKind = 'S' | 'W' | 'G' | 'R';
const EVENT_KINDS = { Staked: 'S', Withdrew: 'W', Gave: 'G', Rwd: 'R' } as const;

interface Ktv2Event {
  block: number;
  logIndex: number;
  kind: EventKind;
  user: string;
  amount: bigint;
  txHash?: string;
  /** Unix seconds */
  time?: number;
}

/** Snapshot row: [block, logIndex, kind, user, amount], plus [txHash, unix time] for R rows. */
type SnapshotRow = [number, number, EventKind, string, string, string?, number?];

interface HistorySnapshot {
  version: 1;
  banks: Record<string, { address: string; toBlock: number; events: SnapshotRow[] }>;
}

interface StoredWinner {
  user: string;
  reward: string;
  block: number;
  logIndex: number;
  txHash: string;
  /** Unix seconds (estimated for events newer than the snapshot) */
  time: number;
}

interface Ktv2History {
  address: string;
  /** Last block whose events are included */
  scannedTo: number;
  /** When new events were last looked for (ms) */
  checkedAt: number;
  /** user -> [net staked (wei), stake count] */
  stakers: Record<string, [string, number]>;
  /** user -> [total given (wei), donation count] */
  donors: Record<string, [string, number]>;
  /** Newest first */
  winners: StoredWinner[];
}

const emptyHistory = (address: string, startBlock: number): Ktv2History => ({
  address,
  scannedTo: startBlock - 1,
  checkedAt: 0,
  stakers: {},
  donors: {},
  winners: [],
});

const applyEvents = (history: Ktv2History, events: Ktv2Event[]) => {
  const ordered = [...events].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  for (const event of ordered) {
    if (event.kind === 'S' || event.kind === 'G') {
      const totals = event.kind === 'S' ? history.stakers : history.donors;
      const current = totals[event.user];
      totals[event.user] = current
        ? [(BigInt(current[0]) + event.amount).toString(), current[1] + 1]
        : [event.amount.toString(), 1];
    } else if (event.kind === 'W') {
      // Withdrawals only reduce addresses that have staked
      const current = history.stakers[event.user];
      if (current) history.stakers[event.user] = [(BigInt(current[0]) - event.amount).toString(), current[1]];
    } else if (event.user !== zeroAddress) {
      // A reward to the zero address means the epoch had no winner
      history.winners.push({
        user: event.user,
        reward: event.amount.toString(),
        block: event.block,
        logIndex: event.logIndex,
        txHash: event.txHash ?? '',
        time: event.time ?? 0,
      });
    }
  }
  history.winners.sort((a, b) => b.block - a.block || b.logIndex - a.logIndex);
  history.winners = history.winners.slice(0, MAX_STORED_WINNERS);
};

const decodeKtv2Logs = (logs: RawLog[], latestBlock: bigint): Ktv2Event[] => {
  const events: Ktv2Event[] = [];
  for (const log of logs) {
    try {
      const { eventName, args } = decodeEventLog({
        abi: KTV2_EVENTS,
        topics: log.topics as [Hex, ...Hex[]],
        data: log.data,
      });
      events.push({
        block: Number(log.blockNumber),
        logIndex: log.logIndex,
        kind: EVENT_KINDS[eventName],
        user: args.user.toLowerCase(),
        amount: args.amount,
        txHash: log.transactionHash,
        time: Math.floor(estimateBlockTimeMs(log.blockNumber, latestBlock) / 1000),
      });
    } catch {
      // Not one of the tracked events
    }
  }
  return events;
};

let snapshotRequest: Promise<HistorySnapshot | null> | null = null;

const loadSnapshot = (): Promise<HistorySnapshot | null> => {
  if (!snapshotRequest) {
    snapshotRequest = fetch(HISTORY_SNAPSHOT_URL)
      .then((res) => (res.ok ? (res.json() as Promise<HistorySnapshot>) : null))
      .then((snapshot) => (snapshot?.version === 1 ? snapshot : null))
      .catch(() => null);
  }
  return snapshotRequest;
};

const historyFromSnapshot = async (
  token: BurnBank,
  address: string,
  startBlock: number
): Promise<Ktv2History | null> => {
  const bank = (await loadSnapshot())?.banks[token.id];
  if (!bank || bank.address.toLowerCase() !== address) return null;

  const history = emptyHistory(address, startBlock);
  applyEvents(
    history,
    bank.events.map(([block, logIndex, kind, user, amount, txHash, time]) => ({
      block,
      logIndex,
      kind,
      user,
      amount: BigInt(amount),
      txHash,
      time,
    }))
  );
  history.scannedTo = bank.toBlock;
  return history;
};

const sessionHistories = new Map<string, Ktv2History>();
const historyKey = (tokenId: string) => `${HISTORY_KEY_PREFIX}${tokenId}`;

const loadStoredHistory = (token: BurnBank, address: string): Ktv2History | null => {
  const inSession = sessionHistories.get(token.id);
  if (inSession) return inSession;
  try {
    const raw = localStorage.getItem(historyKey(token.id));
    if (!raw) return null;
    const history = JSON.parse(raw) as Ktv2History;
    return history.address === address ? history : null;
  } catch {
    return null;
  }
};

const storeHistory = (token: BurnBank, history: Ktv2History) => {
  sessionHistories.set(token.id, history);
  try {
    localStorage.setItem(historyKey(token.id), JSON.stringify(history));
  } catch {
    // localStorage might be full; the session copy still works
  }
};

const syncHistory = async (token: BurnBank, address: string, startBlock: number): Promise<Ktv2History> => {
  let history = loadStoredHistory(token, address);
  if (history && Date.now() - history.checkedAt < HISTORY_CHECK_INTERVAL) return history;

  const latestBlock = await getViemClient().getBlockNumber();
  const target = Number(latestBlock - SAFE_BLOCK_LAG);

  // The snapshot saves fetching old blocks: use it when it is further along than this browser's copy
  if (!history || target - history.scannedTo > Number(GETLOGS_MAX_BLOCKS)) {
    const fromSnapshot = await historyFromSnapshot(token, address, startBlock);
    if (fromSnapshot && (!history || fromSnapshot.scannedTo > history.scannedTo)) history = fromSnapshot;
  }
  if (!history) history = emptyHistory(address, startBlock);

  if (history.scannedTo < target) {
    // Stops early if its request budget runs out; the next check continues from scannedTo
    const { logs, scannedTo } = await fetchLogs({
      address: address as Address,
      topics: [KTV2_EVENT_TOPICS],
      fromBlock: BigInt(history.scannedTo + 1),
      toBlock: BigInt(target),
    });
    applyEvents(history, decodeKtv2Logs(logs, latestBlock));
    history.scannedTo = Number(scannedTo);
  }

  history.checkedAt = Date.now();
  storeHistory(token, history);
  return history;
};

const pendingSyncs = new Map<string, Promise<Ktv2History>>();

/** Event history for a bank, or null when the bank has no Ktv2 contract. Concurrent calls share one sync. */
const getHistory = (token: BurnBank): Promise<Ktv2History> | null => {
  if (!token.ktv2Address || !token.ktv2StartBlock) return null;
  let sync = pendingSyncs.get(token.id);
  if (!sync) {
    sync = syncHistory(token, token.ktv2Address.toLowerCase(), token.ktv2StartBlock).finally(() =>
      pendingSyncs.delete(token.id)
    );
    pendingSyncs.set(token.id, sync);
  }
  return sync;
};

const byAmountDesc = (a: { amount: bigint }, b: { amount: bigint }) =>
  a.amount === b.amount ? 0 : b.amount > a.amount ? 1 : -1;

// Fetch Ktv2 contract stats via view functions
export const fetchKtv2Stats = async (token: BurnBank): Promise<Ktv2Stats | null> => {
  if (!token.ktv2Address) return null;

  const client = getViemClient();

  try {
    const [totalStk, totalGvn, totalBurned, epochInterval, startBlock, dest] = await Promise.all([
      client.readContract({
        address: token.ktv2Address,
        abi: KTV2_ABI,
        functionName: 'totalStk',
      }),
      client.readContract({
        address: token.ktv2Address,
        abi: KTV2_ABI,
        functionName: 'totalGvn',
      }),
      client.readContract({
        address: token.ktv2Address,
        abi: KTV2_ABI,
        functionName: 'totalBurned',
      }),
      client.readContract({
        address: token.ktv2Address,
        abi: KTV2_ABI,
        functionName: 'epochInterval',
      }),
      client.readContract({
        address: token.ktv2Address,
        abi: KTV2_ABI,
        functionName: 'startBlock',
      }),
      client.readContract({
        address: token.ktv2Address,
        abi: KTV2_ABI,
        functionName: 'dest',
      }),
    ]);

    return {
      totalStaked: Number(formatUnits(totalStk, token.decimals)),
      totalGiven: Number(formatEther(totalGvn)),
      totalBurnedViaKtv2: Number(formatUnits(totalBurned, token.decimals)),
      epochInterval: Number(epochInterval),
      currentEpochStart: Number(startBlock),
      charityAddress: dest as `0x${string}`,
    };
  } catch (error) {
    console.error('Failed to fetch Ktv2 stats:', error);
    return null;
  }
};

export interface TopStakersResult {
  topStakers: TopStaker[];
  uniqueStakerCount: number;
}

// Top stakers by net stake (counts ALL unique active stakers, returns top N)
export const fetchTopStakers = async (
  token: BurnBank,
  limit: number = 10
): Promise<TopStakersResult> => {
  const empty = { topStakers: [], uniqueStakerCount: 0 };
  const historyRequest = getHistory(token);
  if (!historyRequest) return empty;

  try {
    const history = await historyRequest;
    const activeStakers = Object.entries(history.stakers)
      .map(([address, [amount, count]]) => ({ address, amount: BigInt(amount), count }))
      .filter((staker) => staker.amount > 0n)
      .sort(byAmountDesc);
    const top = activeStakers.slice(0, limit);
    const ensNames = await resolveEnsNames(top.map((staker) => staker.address));

    const topStakers: TopStaker[] = top.map((staker, index) => ({
      rank: index + 1,
      address: staker.address,
      ensName: ensNames.get(staker.address) || undefined,
      stakedAmount: Number(formatUnits(staker.amount, token.decimals)),
      stakeCount: staker.count,
    }));

    return { topStakers, uniqueStakerCount: activeStakers.length };
  } catch (error) {
    console.error('Failed to fetch top stakers:', error);
    return empty;
  }
};

// Top donors by total given (Gave events)
export const fetchTopDonors = async (
  token: BurnBank,
  limit: number = 10
): Promise<TopDonor[]> => {
  const historyRequest = getHistory(token);
  if (!historyRequest) return [];

  try {
    const history = await historyRequest;
    const top = Object.entries(history.donors)
      .map(([address, [amount, count]]) => ({ address, amount: BigInt(amount), count }))
      .sort(byAmountDesc)
      .slice(0, limit);
    const ensNames = await resolveEnsNames(top.map((donor) => donor.address));

    return top.map((donor, index) => ({
      rank: index + 1,
      address: donor.address,
      ensName: ensNames.get(donor.address) || undefined,
      totalGiven: Number(formatEther(donor.amount)),
      donationCount: donor.count,
    }));
  } catch (error) {
    console.error('Failed to fetch top donors:', error);
    return [];
  }
};

// Most recent winners (Rwd events)
export const fetchRecentWinners = async (
  token: BurnBank,
  limit: number = 10
): Promise<Winner[]> => {
  const historyRequest = getHistory(token);
  if (!historyRequest) return [];

  try {
    const history = await historyRequest;
    const recent = history.winners.slice(0, limit);
    if (recent.length === 0) return [];
    const ensNames = await resolveEnsNames(recent.map((winner) => winner.user));

    return recent.map((winner) => ({
      address: winner.user,
      ensName: ensNames.get(winner.user) || undefined,
      reward: Number(formatEther(BigInt(winner.reward))),
      blockNumber: winner.block,
      txHash: winner.txHash,
      date: winner.time
        ? new Date(winner.time * 1000).toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
          })
        : undefined,
    }));
  } catch (error) {
    console.error('Failed to fetch recent winners:', error);
    return [];
  }
};

// Fetch current ETH balance of Ktv2 contract (rewards pool)
export const fetchKtv2EthBalance = async (token: BurnBank): Promise<number> => {
  if (!token.ktv2Address) return 0;
  const client = getViemClient();
  try {
    const balance = await client.getBalance({ address: token.ktv2Address });
    return Number(formatEther(balance));
  } catch {
    return 0;
  }
};

// Fetch ETH price in USD from Chainlink
export const fetchEthPriceUsd = async (): Promise<number | null> => {
  // Check cache first (shared across all tokens)
  const cached = getFromCache<number>('global', 'ethPrice', ETH_PRICE_CACHE_DURATION);
  if (cached) return cached.data;

  const client = getViemClient();

  try {
    const ethUsdPrice = await client.readContract({
      address: WETH_USD_CHAINLINK_ADDRESS,
      abi: [{
        inputs: [],
        name: 'latestAnswer',
        outputs: [{ name: '', type: 'int256' }],
        stateMutability: 'view',
        type: 'function',
      }],
      functionName: 'latestAnswer',
    });

    const price = Number(ethUsdPrice) / 1e8;
    setCache('global', 'ethPrice', price, 0);
    return price;
  } catch {
    return null;
  }
};

// Fetch all Ktv2 data in parallel (optimized)
export const fetchAllKtv2Data = async (token: BurnBank): Promise<Ktv2Data | null> => {
  if (!token.ktv2Address) return null;

  const client = getViemClient();
  const latestBlock = await client.getBlockNumber();
  const currentBlock = Number(latestBlock);

  // Check if we have cached stats
  const cachedStats = getFromCache<Ktv2Stats>(token.id, 'stats', STATS_CACHE_DURATION);

  // Fetch all data in parallel (including ETH price and contract balance)
  const [stats, stakersResult, topDonors, recentWinners, ethPriceUsd, currentRewardsEth] = await Promise.all([
    cachedStats ? Promise.resolve(cachedStats.data) : fetchKtv2Stats(token),
    fetchTopStakers(token),
    fetchTopDonors(token),
    fetchRecentWinners(token),
    fetchEthPriceUsd(),
    fetchKtv2EthBalance(token),
  ]);

  if (!stats) return null;

  // Cache stats if freshly fetched
  if (!cachedStats) {
    setCache(token.id, 'stats', stats, currentBlock);
  }

  return {
    stats,
    topStakers: stakersResult.topStakers,
    topDonors,
    recentWinners,
    ethPriceUsd,
    currentBlock,
    currentRewardsEth,
    uniqueStakerCount: stakersResult.uniqueStakerCount,
  };
};

// Clear cache for a specific token (useful for manual refresh)
export const clearKtv2Cache = (tokenId: string) => {
  localStorage.removeItem(getCacheKey(tokenId, 'stats'));
  localStorage.removeItem(historyKey(tokenId));
  sessionHistories.delete(tokenId);
};
