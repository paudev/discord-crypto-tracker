import { CHAIN_CHOICES } from './discord.js';

const DEX_API = 'https://api.dexscreener.com';
const SUPPORTED = new Set(CHAIN_CHOICES.map(x => x.value));
const SOLANA = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM = /^0x[a-fA-F0-9]{40}$/;

export function normalizeToken(chain, address) {
  const c = String(chain ?? '').toLowerCase().trim();
  let a = String(address ?? '').trim();
  if (!SUPPORTED.has(c)) throw new Error('Unsupported chain. Choose one of the offered networks.');
  if (c === 'ronin' && /^ronin:[a-fA-F0-9]{40}$/i.test(a)) a = '0x' + a.slice(6);
  if (c === 'solana' ? !SOLANA.test(a) : !EVM.test(a)) throw new Error(`Invalid ${c} token contract address.`);
  return { chain: c, address: c === 'solana' ? a : a.toLowerCase() };
}

function matchAddress(a, b, chain) {
  return chain === 'solana' ? a === b : String(a).toLowerCase() === String(b).toLowerCase();
}

// Compact pool identity used for rug baseline tracking and ATH confirmation.
// Pool selection itself always follows the current highest-liquidity market.
export function poolKey(pair) {
  const address = String(pair?.pairAddress || '');
  return address.length > 20 ? address.slice(0, 8) + address.slice(-8) : address;
}
export function selectBestPair(pairs, token) {
  if (!Array.isArray(pairs)) return null;
  const valid = pairs.filter(p => p && p.chainId === token.chain &&
    matchAddress(p.baseToken?.address, token.address, token.chain) &&
    Number.isFinite(Number(p.priceUsd)) && Number(p.priceUsd) > 0);
  // Ignore the historically saved pool. All tracker features must follow
  // the most liquid currently valid base-token pool from this one DEX response.
  // Missing/invalid liquidity ranks below any valid reported USD liquidity.
  const usdLiquidity = p => {
    if (p.liquidity?.usd == null) return -1;
    const value = Number(p.liquidity.usd);
    return Number.isFinite(value) && value >= 0 ? value : -1;
  };
  return valid.sort((a, b) => usdLiquidity(b) - usdLiquidity(a))[0] ?? null;
}


// Cross-check candidate ATH prices against other reasonably liquid pools
// returned by the SAME DEX Screener request. A persistently mispriced
// individual pool should not establish a public "new high" if the other
// trading pools disagree. One-pool tokens fall back to temporal confirmation.
export function withAthPoolConsensus(selected, pairs, token) {
  if (!selected || !Array.isArray(pairs)) return selected;
  const price = Number(selected.priceUsd), selectedLiquidity = Number(selected.liquidity?.usd);
  if (!Number.isFinite(price) || price <= 0) return selected;
  const comparableFloor = Number.isFinite(selectedLiquidity) && selectedLiquidity > 0
    ? Math.max(1000, Math.min(5000, selectedLiquidity * 0.25)) : 5000;
  const peers = pairs.filter(p => p && p !== selected && p.pairAddress !== selected.pairAddress &&
    p.chainId === token.chain &&
    matchAddress(p.baseToken?.address, token.address, token.chain) &&
    Number.isFinite(Number(p.priceUsd)) && Number(p.priceUsd) > 0 &&
    Number.isFinite(Number(p.liquidity?.usd)) &&
    Number(p.liquidity.usd) >= comparableFloor);
  const discordant = peers.some(p => Math.abs(Number(p.priceUsd) / price - 1) > 0.20);
  return { ...selected, _athPoolConsensus: { peers: peers.length, discordant } };
}

async function fetchTokenPools(token, fetcher) {
  const { chain, address } = normalizeToken(token.chain, token.address);
  const url = `${DEX_API}/token-pairs/v1/${chain}/${encodeURIComponent(address)}`;
  const response = await fetcher(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(11000) });
  if (!response.ok) throw new Error(`DEX Screener returned HTTP ${response.status}`);
  const pairs = await response.json();
  if (!Array.isArray(pairs)) throw new Error('DEX Screener returned invalid token data');
  return { chain, address, pairs };
}

export function selectAthPair(pairs, token) {
  return withAthPoolConsensus(selectBestPair(pairs, token), pairs, token);
}

export async function fetchTokenPair(token, fetcher = globalThis.fetch) {
  const { chain, address, pairs } = await fetchTokenPools(token, fetcher);
  // A single-token fetch uses the same most-liquid-pool choice as batched
  // refreshes, regardless of any historically saved token.p or token.r.
  return selectAthPair(pairs, { chain, address });
}

function marketEntry(token, pairs, normalized) {
  const primary = selectAthPair(pairs, normalized);
  const oldKey = token.r?.[0];
  const previousRugPair = oldKey ? pairs.find(p => p && p.chainId === normalized.chain &&
    matchAddress(p.baseToken?.address, normalized.address, normalized.chain) &&
    poolKey(p) === oldKey) || null : null;
  return { token, pair: primary, athPair: primary, previousRugPair, poolDataAvailable: true };
}

export async function fetchAllPairs(tokens, fetcher = globalThis.fetch) {
  // Batch up to 30 token addresses per chain to reduce requests per minute.
  const results = new Array(tokens.length), grouped = new Map();
  tokens.forEach((token, index) => {
    const list = grouped.get(token.chain) || [];
    list.push({ token, index });
    grouped.set(token.chain, list);
  });
  const batches = [];
  for (const [chain, items] of grouped)
    for (let i = 0; i < items.length; i += 30) batches.push({ chain, items: items.slice(i, i + 30) });
  await Promise.all(batches.map(async ({ chain, items }) => {
    try {
      if (items.length === 1) {
        const { token, index } = items[0];
        const { chain: tokenChain, address, pairs } = await fetchTokenPools(token, fetcher);
        results[index] = marketEntry(token, pairs, { chain: tokenChain, address });
        return;
      }
      const addresses = items.map(({ token }) => normalizeToken(token.chain, token.address).address);
      const url = DEX_API + '/tokens/v1/' + chain + '/' + addresses.map(encodeURIComponent).join(',');
      const response = await fetcher(url, {
        headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(11000),
      });
      if (!response.ok) throw new Error('DEX Screener returned HTTP ' + response.status);
      const pairs = await response.json();
      if (!Array.isArray(pairs)) throw new Error('DEX Screener returned invalid token data');
      for (const { token, index } of items) {
        results[index] = marketEntry(token, pairs, token);
      }
    } catch (error) {
      for (const { token, index } of items) results[index] = { token, pair: null, error: error.message };
    }
  }));
  return results;
}
