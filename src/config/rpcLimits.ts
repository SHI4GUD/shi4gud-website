/**
 * Limits on blockchain log requests. This site runs in each visitor's browser,
 * so every limit below applies per visitor and keeps the paid RPC bill small.
 */

/** Max blocks per eth_getLogs request (the Alchemy Pay As You Go limit is 10,000). */
export const GETLOGS_MAX_BLOCKS = 10_000n;

/** Max eth_getLogs requests to the free public RPCs for one query; the rest is fetched on a later visit. */
export const GETLOGS_MAX_FREE_REQUESTS = 40;

/** Max eth_getLogs requests to the paid RPCs per page load, used only when the free ones fail. */
export const GETLOGS_MAX_PAID_REQUESTS = 10;

/** Stay this many blocks behind the chain tip, so blocks are settled before they are cached. */
export const SAFE_BLOCK_LAG = 12n;

/** Measured average Ethereum block time, used to estimate dates without fetching blocks. */
export const AVG_BLOCK_TIME_SECONDS = 12.05;

/** Estimated time (ms since epoch) of a block, from how far it is behind the latest block. */
export const estimateBlockTimeMs = (block: bigint | number, latestBlock: bigint | number): number =>
  Date.now() - Number(BigInt(latestBlock) - BigInt(block)) * AVG_BLOCK_TIME_SECONDS * 1000;
