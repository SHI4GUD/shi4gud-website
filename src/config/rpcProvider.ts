import { createPublicClient, http, fallback, type PublicClient, type Transport } from 'viem';
import { mainnet } from 'viem/chains';

const ALCHEMY_API_KEY = import.meta.env.VITE_ALCHEMY_API_KEY;
const INFURA_API_KEY = import.meta.env.VITE_INFURA_API_KEY;

const ALCHEMY_RPC_URL = `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_API_KEY}`;
const INFURA_RPC_URL = `https://mainnet.infura.io/v3/${INFURA_API_KEY}`;

/**
 * Free public RPCs, always tried before the paid keys (Alchemy, Infura).
 * publicnode only serves recent blocks; mevblocker also serves old logs (10,000 blocks per request max).
 */
const PUBLICNODE_RPC_URL = 'https://ethereum-rpc.publicnode.com';
const MEVBLOCKER_RPC_URL = 'https://rpc.mevblocker.io';

// Public RPCs sometimes leave a request hanging; a short timeout and a retry beats waiting (or paying)
const freeTransport = (url: string): Transport => http(url, { retryCount: 2, retryDelay: 300, timeout: 8_000 });

const paidTransports = (): Transport[] => {
  const transports: Transport[] = [];
  if (ALCHEMY_API_KEY && ALCHEMY_API_KEY !== 'YOUR_ALCHEMY_API_KEY') {
    transports.push(http(ALCHEMY_RPC_URL, { name: 'Alchemy', retryCount: 1, retryDelay: 1000 }));
  }
  if (INFURA_API_KEY && INFURA_API_KEY !== 'YOUR_INFURA_API_KEY') {
    transports.push(http(INFURA_RPC_URL, { name: 'Infura', retryCount: 1, retryDelay: 1000 }));
  }
  return transports;
};

const createClient = (transports: Transport[]): PublicClient =>
  createPublicClient({
    chain: mainnet,
    // Contract reads made at the same moment are merged into one eth_call (Multicall3).
    batch: { multicall: true },
    // Each transport already retries on its own; retrying the whole list would repeat paid calls.
    transport: fallback(transports, { rank: false, retryCount: 0 }),
  });

let readClient: PublicClient | null = null;
let freeLogsClient: PublicClient | null = null;
let paidLogsClient: PublicClient | null | undefined;

/** Client for reads (contract calls, balances, block number, ENS): free RPCs first, paid ones as fallback. */
export const getViemClient = (): PublicClient => {
  if (!readClient) {
    readClient = createClient([
      freeTransport(PUBLICNODE_RPC_URL),
      freeTransport(MEVBLOCKER_RPC_URL),
      ...paidTransports(),
    ]);
  }
  return readClient;
};

/** Client for eth_getLogs on the free RPCs only. mevblocker comes first because it serves old blocks. */
export const getFreeLogsClient = (): PublicClient => {
  if (!freeLogsClient) {
    freeLogsClient = createClient([freeTransport(MEVBLOCKER_RPC_URL), freeTransport(PUBLICNODE_RPC_URL)]);
  }
  return freeLogsClient;
};

/** Client for eth_getLogs on the paid RPCs, or null when no paid key is set. */
export const getPaidLogsClient = (): PublicClient | null => {
  if (paidLogsClient === undefined) {
    const transports = paidTransports();
    paidLogsClient = transports.length > 0 ? createClient(transports) : null;
  }
  return paidLogsClient;
};
