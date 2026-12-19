import { getViemClient } from '../config/rpcProvider';

/** ENS names saved in the browser, so repeat visits don't look them up again. */
const STORAGE_KEY = 'ens_names_v1';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_ENTRIES = 500;

/** address -> [ENS name or null, when it was looked up (ms)] */
type StoredNames = Record<string, [string | null, number]>;

const sessionNames = new Map<string, string | null>();
const pending = new Map<string, Promise<string | null>>();
let storedNames: StoredNames | null = null;

const getStoredNames = (): StoredNames => {
  if (!storedNames) {
    try {
      storedNames = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as StoredNames;
    } catch {
      storedNames = {};
    }
  }
  return storedNames;
};

const saveStoredNames = () => {
  const names = getStoredNames();
  const entries = Object.entries(names);
  if (entries.length > MAX_ENTRIES) {
    entries.sort((a, b) => b[1][1] - a[1][1]);
    storedNames = Object.fromEntries(entries.slice(0, MAX_ENTRIES));
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(storedNames));
  } catch {
    // localStorage might be full or unavailable; the session cache still works
  }
};

const lookUp = async (address: string): Promise<string | null> => {
  try {
    const name = await getViemClient().getEnsName({ address: address as `0x${string}` });
    sessionNames.set(address, name);
    getStoredNames()[address] = [name, Date.now()];
    saveStoredNames();
    return name;
  } catch {
    // Not saved, so a later visit tries again; this page load won't.
    sessionNames.set(address, null);
    return null;
  }
};

export const resolveEnsName = async (address: string): Promise<string | null> => {
  const key = address.toLowerCase();
  if (sessionNames.has(key)) return sessionNames.get(key) ?? null;

  const stored = getStoredNames()[key];
  if (stored && Date.now() - stored[1] < MAX_AGE_MS) {
    sessionNames.set(key, stored[0]);
    return stored[0];
  }

  let lookup = pending.get(key);
  if (!lookup) {
    lookup = lookUp(key).finally(() => pending.delete(key));
    pending.set(key, lookup);
  }
  return lookup;
};

/** Resolves several addresses; lookups not already cached go out together and share one multicall. */
export const resolveEnsNames = async (addresses: string[]): Promise<Map<string, string | null>> => {
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  const names = await Promise.all(unique.map((address) => resolveEnsName(address)));
  return new Map(unique.map((address, i) => [address, names[i]]));
};
