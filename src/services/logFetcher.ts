import { numberToHex, type Address, type Hex, type LogTopic, type PublicClient } from 'viem';
import { getFreeLogsClient, getPaidLogsClient } from '../config/rpcProvider';
import {
  GETLOGS_MAX_BLOCKS,
  GETLOGS_MAX_FREE_REQUESTS,
  GETLOGS_MAX_PAID_REQUESTS,
} from '../config/rpcLimits';

export interface RawLog {
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  logIndex: number;
  transactionHash: Hex;
}

export interface LogQuery {
  address: Address;
  /** eth_getLogs topic filters: per position, one value, a list of alternatives, or null for any. */
  topics: LogTopic[];
  fromBlock: bigint;
  toBlock: bigint;
}

export interface LogQueryResult {
  /** Logs found, oldest first. */
  logs: RawLog[];
  /** Last block covered. Below toBlock when a request budget ran out or a request failed: fetch the rest later. */
  scannedTo: bigint;
}

/** Paid requests left for this page load, shared by every query. */
let paidRequestsLeft = GETLOGS_MAX_PAID_REQUESTS;

const requestLogs = (client: PublicClient, query: LogQuery, fromBlock: bigint, toBlock: bigint) =>
  client.request({
    method: 'eth_getLogs',
    params: [
      {
        address: query.address,
        topics: query.topics,
        fromBlock: numberToHex(fromBlock),
        toBlock: numberToHex(toBlock),
      },
    ],
  });

/**
 * Fetches logs in requests of at most GETLOGS_MAX_BLOCKS blocks, oldest first.
 * Each request goes to the free RPCs; a paid one is used only when they fail, and only
 * within the page-load budget. Stops early when a budget runs out (see scannedTo).
 */
export const fetchLogs = async (query: LogQuery): Promise<LogQueryResult> => {
  const logs: RawLog[] = [];
  let scannedTo = query.fromBlock - 1n;

  for (let freeRequests = 0; scannedTo < query.toBlock; freeRequests++) {
    if (freeRequests >= GETLOGS_MAX_FREE_REQUESTS) break;
    const fromBlock = scannedTo + 1n;
    const chunkEnd = fromBlock + GETLOGS_MAX_BLOCKS - 1n;
    const toBlock = chunkEnd < query.toBlock ? chunkEnd : query.toBlock;

    let rows;
    try {
      rows = await requestLogs(getFreeLogsClient(), query, fromBlock, toBlock);
    } catch {
      const paidClient = getPaidLogsClient();
      if (!paidClient || paidRequestsLeft <= 0) break;
      paidRequestsLeft--;
      try {
        rows = await requestLogs(paidClient, query, fromBlock, toBlock);
      } catch {
        break;
      }
    }

    for (const row of rows) {
      if (row.removed || row.blockNumber === null || row.logIndex === null || row.transactionHash === null) continue;
      logs.push({
        topics: row.topics,
        data: row.data,
        blockNumber: BigInt(row.blockNumber),
        logIndex: Number(row.logIndex),
        transactionHash: row.transactionHash,
      });
    }
    scannedTo = toBlock;
  }

  return { logs, scannedTo };
};
