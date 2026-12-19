import { decodeEventLog, formatUnits, pad, parseAbiItem, toEventSelector, type Hex } from 'viem';
import { getViemClient } from '../config/rpcProvider';
import { BurnBank, BurnDataPoint, BurnTransaction, BurnStats } from '../types/types';
import {
  PRICE_ORACLE_ADDRESS,
  WETH_USD_CHAINLINK_ADDRESS,
  getPoolAddress,
  ENABLE_TRANSACTION_FETCHING,
  ENABLE_PRICE_FETCHING,
} from '../config/burnBanks';
import { SAFE_BLOCK_LAG, estimateBlockTimeMs } from '../config/rpcLimits';
import { resolveEnsNames } from './ensService';
import { fetchLogs } from './logFetcher';

const ERC20_ABI = [
  {
    inputs: [{ name: 'account', type: 'address' }],
    name: 'balanceOf',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'totalSupply',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

const TRANSFER_EVENT = parseAbiItem(
  'event Transfer(address indexed from, address indexed to, uint256 value)'
);
const TRANSFER_TOPIC = toEventSelector(TRANSFER_EVENT);

const BLOCKS_PER_DAY = 7200n;

type BurnLog = { blockNumber: bigint; value: bigint; from: string; txHash: string };

/**
 * Burn transfers of the last BURN_CACHE_DAYS days are saved in localStorage, so each
 * visit only fetches blocks it hasn't seen.
 */
const BURN_CACHE_KEY_PREFIX = 'burn_logs_v1_';
const BURN_CACHE_DAYS = 30; // the longest chart range

/** [block, logIndex, value, from, txHash] */
type StoredBurn = [number, number, string, string, string];

interface BurnCache {
  contract: string;
  burnAddresses: string;
  /** First and last block covered */
  fromBlock: number;
  toBlock: number;
  /** Oldest first */
  logs: StoredBurn[];
}

const loadBurnCache = (token: BurnBank): BurnCache | null => {
  try {
    const raw = localStorage.getItem(`${BURN_CACHE_KEY_PREFIX}${token.id}`);
    if (!raw) return null;
    const cache = JSON.parse(raw) as BurnCache;
    const sameQuery =
      cache.contract === token.contractAddress.toLowerCase() &&
      cache.burnAddresses === token.burnAddresses.join(',').toLowerCase();
    return sameQuery ? cache : null;
  } catch {
    return null;
  }
};

const saveBurnCache = (token: BurnBank, cache: BurnCache) => {
  try {
    localStorage.setItem(`${BURN_CACHE_KEY_PREFIX}${token.id}`, JSON.stringify(cache));
  } catch {
    // localStorage might be full; the next visit fetches again
  }
};

/** Burn transfers (to any burn address) in [fromBlock, toBlock], in one request per 10k blocks. */
const fetchBurnTransfers = async (token: BurnBank, fromBlock: number, toBlock: number) => {
  const { logs, scannedTo } = await fetchLogs({
    address: token.contractAddress,
    topics: [TRANSFER_TOPIC, null, token.burnAddresses.map((address) => pad(address).toLowerCase() as Hex)],
    fromBlock: BigInt(fromBlock),
    toBlock: BigInt(toBlock),
  });

  const burns: StoredBurn[] = [];
  for (const log of logs) {
    try {
      const { args } = decodeEventLog({
        abi: [TRANSFER_EVENT],
        topics: log.topics as [Hex, ...Hex[]],
        data: log.data,
      });
      burns.push([Number(log.blockNumber), log.logIndex, args.value.toString(), args.from, log.transactionHash]);
    } catch {
      // Not a standard Transfer log
    }
  }
  return { burns, scannedTo: Number(scannedTo) };
};

export const fetchBurnedBalance = async (token: BurnBank): Promise<bigint> => {
  const client = getViemClient();

  try {
    const balances = await Promise.all(
      token.burnAddresses.map((address) =>
        client.readContract({
          address: token.contractAddress,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [address],
        })
      )
    );
    return balances.reduce((total, balance) => total + balance, 0n);
  } catch {
    throw new Error('Failed to fetch burned balance');
  }
};

/** Burn transfers of the last `days` days, using and updating the localStorage cache. */
const fetchBurnLogs = async (token: BurnBank, days: number, latestBlock: bigint): Promise<BurnLog[]> => {
  const target = Number(latestBlock - SAFE_BLOCK_LAG);
  const keepFrom = Math.max(0, target - Number(BLOCKS_PER_DAY) * BURN_CACHE_DAYS);
  const wantFrom = Math.max(0, target - Number(BLOCKS_PER_DAY) * days);

  let cache = loadBurnCache(token);
  if (cache && cache.toBlock < keepFrom) cache = null; // too old to extend
  if (!cache) {
    cache = {
      contract: token.contractAddress.toLowerCase(),
      burnAddresses: token.burnAddresses.join(',').toLowerCase(),
      fromBlock: wantFrom,
      toBlock: wantFrom - 1,
      logs: [],
    };
  }

  // Blocks newer than the cache
  if (cache.toBlock < target) {
    const newer = await fetchBurnTransfers(token, cache.toBlock + 1, target);
    cache.logs.push(...newer.burns);
    cache.toBlock = Math.max(cache.toBlock, newer.scannedTo);
  }

  // Blocks older than the cache, when a longer range is asked for
  if (wantFrom < cache.fromBlock) {
    const older = await fetchBurnTransfers(token, wantFrom, cache.fromBlock - 1);
    if (older.scannedTo === cache.fromBlock - 1) {
      cache.logs.unshift(...older.burns);
      cache.fromBlock = wantFrom;
    }
  }

  cache.logs = cache.logs.filter(([block]) => block >= keepFrom);
  cache.fromBlock = Math.max(cache.fromBlock, keepFrom);
  saveBurnCache(token, cache);

  return cache.logs
    .filter(([block]) => block >= wantFrom)
    .map(([block, , value, from, txHash]) => ({ blockNumber: BigInt(block), value: BigInt(value), from, txHash }));
};

const aggregateBurnsByDay = (
  logs: Array<{ blockNumber: bigint; value: bigint }>,
  latestBlock: bigint,
  decimals: number,
  days: number
): Map<string, number> => {
  const burnsByDay = new Map<string, number>();
  const now = new Date();
  
  for (let i = 0; i < days; i++) {
    const date = new Date(now);
    date.setDate(date.getDate() - i);
    const dateKey = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    burnsByDay.set(dateKey, 0);
  }
  
  for (const log of logs) {
    const blocksAgo = latestBlock - log.blockNumber;
    const daysAgo = Number(blocksAgo / BLOCKS_PER_DAY);
    
    if (daysAgo < days) {
      const date = new Date(now);
      date.setDate(date.getDate() - daysAgo);
      const dateKey = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      
      const amount = Number(formatUnits(log.value, decimals));
      const current = burnsByDay.get(dateKey) || 0;
      burnsByDay.set(dateKey, current + amount);
    }
  }
  
  return burnsByDay;
};

const aggregateBurnsByHour = (
  logs: Array<{ blockNumber: bigint; value: bigint }>,
  latestBlock: bigint,
  decimals: number
): Map<string, number> => {
  const burnsByHour = new Map<string, number>();
  const now = new Date();
  const blocksPerHour = BLOCKS_PER_DAY / 24n;
  
  for (let i = 0; i < 24; i++) {
    const date = new Date(now);
    date.setHours(date.getHours() - i, 0, 0, 0);
    const hourKey = `${date.getMonth()}-${date.getDate()}-${date.getHours()}`;
    burnsByHour.set(hourKey, 0);
  }
  
  for (const log of logs) {
    const blocksAgo = latestBlock - log.blockNumber;
    const hoursAgo = Number(blocksAgo / blocksPerHour);
    
    if (hoursAgo < 24) {
      const date = new Date(now);
      date.setHours(date.getHours() - hoursAgo, 0, 0, 0);
      const hourKey = `${date.getMonth()}-${date.getDate()}-${date.getHours()}`;
      
      const amount = Number(formatUnits(log.value, decimals));
      const current = burnsByHour.get(hourKey) || 0;
      burnsByHour.set(hourKey, current + amount);
    }
  }
  
  return burnsByHour;
};

const buildTransactionsFromLogs = async (
  logs: BurnLog[],
  token: BurnBank,
  latestBlock: bigint,
  limit: number = 20
): Promise<BurnTransaction[]> => {
  const sortedLogs = [...logs]
    .sort((a, b) => Number(b.blockNumber) - Number(a.blockNumber))
    .slice(0, limit);

  if (sortedLogs.length === 0) return [];

  const ensNames = await resolveEnsNames(sortedLogs.map(log => log.from));

  const transactions: BurnTransaction[] = [];
  for (const log of sortedLogs) {
    const amount = Number(formatUnits(log.value, token.decimals));
    // Estimated from the block number (no request per block); off by minutes, at most about an hour
    const date = new Date(estimateBlockTimeMs(log.blockNumber, latestBlock));

    transactions.push({
      txHash: log.txHash,
      date: date.toLocaleString('en-US', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }),
      amount,
      from: log.from,
      fromEns: ensNames.get(log.from.toLowerCase()) || undefined,
    });
  }

  return transactions;
};

export const fetchTokenPriceUsd = async (token: BurnBank): Promise<number | null> => {
  const client = getViemClient();

  try {
    const poolAddress = getPoolAddress(token.id);
    if (!poolAddress) return null;

    // Read together so they share one multicall
    const [priceInWeth, ethUsdPrice] = await Promise.all([
      client.readContract({
        address: PRICE_ORACLE_ADDRESS,
        abi: [{
          inputs: [{ name: 'poolAddr', type: 'address' }],
          name: 'price',
          outputs: [{ name: '', type: 'uint256' }],
          stateMutability: 'view',
          type: 'function',
        }],
        functionName: 'price',
        args: [poolAddress],
      }),
      client.readContract({
        address: WETH_USD_CHAINLINK_ADDRESS,
        abi: [{
          inputs: [],
          name: 'latestAnswer',
          outputs: [{ name: '', type: 'int256' }],
          stateMutability: 'view',
          type: 'function',
        }],
        functionName: 'latestAnswer',
      }),
    ]);

    const priceInWethNumber = Number(formatUnits(priceInWeth, 18));
    const ethUsdNumber = Number(ethUsdPrice) / 1e8;

    return priceInWethNumber * ethUsdNumber;
  } catch {
    return null;
  }
};

export const generateChartData = (
  dailyBurns: Map<string, number>,
  hourlyBurns: Map<string, number>,
  days: number
): BurnDataPoint[] => {
  const now = new Date();
  const chartData: BurnDataPoint[] = [];

  if (days === 1) {
    for (let i = 23; i >= 0; i--) {
      const date = new Date(now);
      date.setHours(date.getHours() - i, 0, 0, 0);
      const dateKey = date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
      const hourKey = `${date.getMonth()}-${date.getDate()}-${date.getHours()}`;
      
      chartData.push({
        date: dateKey,
        totalBurned: hourlyBurns.get(hourKey) || 0,
      });
    }
  } else {
    for (let i = 0; i < days; i++) {
      const date = new Date(now);
      date.setDate(date.getDate() - i);
      const dateKey = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      const dayBurn = dailyBurns.get(dateKey) || 0;

      chartData.unshift({
        date: dateKey,
        totalBurned: dayBurn,
      });
    }
  }

  return chartData;
};

export const fetchAllBurnData = async (
  token: BurnBank,
  days: number = 7
): Promise<{
  stats: BurnStats;
  chartData: BurnDataPoint[];
  transactions: BurnTransaction[];
  priceUsd: number | null;
}> => {
  const client = getViemClient();

  // Started together so the contract reads share one multicall
  const [burnedBalanceRaw, latestBlock, priceUsd] = await Promise.all([
    fetchBurnedBalance(token),
    client.getBlockNumber(),
    ENABLE_PRICE_FETCHING ? fetchTokenPriceUsd(token) : Promise.resolve(null),
  ]);
  const totalBurned = Number(formatUnits(burnedBalanceRaw, token.decimals));

  const fetchDays = Math.max(days, 7);
  const logs = await fetchBurnLogs(token, fetchDays, latestBlock);

  const dailyBurns = aggregateBurnsByDay(logs, latestBlock, token.decimals, fetchDays);

  const hourlyBurns = days === 1
    ? aggregateBurnsByHour(logs, latestBlock, token.decimals)
    : new Map<string, number>();

  const transactions = ENABLE_TRANSACTION_FETCHING
    ? await buildTransactionsFromLogs(logs, token, latestBlock, 20)
    : [];

  const now = new Date();
  const todayKey = now.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const burnedToday = dailyBurns.get(todayKey) || 0;
  
  let burned7d = 0;
  for (let i = 0; i < 7; i++) {
    const date = new Date(now);
    date.setDate(date.getDate() - i);
    const dateKey = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    burned7d += dailyBurns.get(dateKey) || 0;
  }

  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayKey = yesterday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const burnedYesterday = dailyBurns.get(yesterdayKey) || 0;
  
  const burnRateChange = burnedYesterday > 0 
    ? ((burnedToday - burnedYesterday) / burnedYesterday) * 100 
    : undefined;

  const stats: BurnStats = {
    totalBurned,
    totalSupply: token.totalSupply,
    burnedToday,
    burned7d,
    burnRateChange,
  };

  const chartData = generateChartData(dailyBurns, hourlyBurns, days);

  return {
    stats,
    chartData,
    transactions,
    priceUsd,
  };
};
