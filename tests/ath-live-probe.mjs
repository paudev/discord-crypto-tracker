const mint = '8wgwVYMZarRJrhLhhefXTmRFeZ6FmDv8oGJ477WLpump';
const url = 'https://api.geckoterminal.com/api/v2/simple/networks/solana/token_price/' +
  mint + '?include_market_cap=true&mcap_fdv_fallback=false';
const response = await fetch(url, { headers: { Accept: 'application/json;version=20230203' },
  signal: AbortSignal.timeout(10000) });
const json = await response.json();
const quote = json?.data?.attributes?.token_prices?.[mint];
console.log('[ATH source connectivity probe] HTTP', response.status,
  'STOW independent price:', quote ?? 'missing',
  'market_cap:', json?.data?.attributes?.market_cap_usd?.[mint] ?? 'not independently verified');
if (!response.ok || !Number.isFinite(Number(quote)) || Number(quote)<=0)process.exit(1);

const dexUrl = 'https://api.dexscreener.com/token-pairs/v1/solana/' + mint;
try {
  const dexResponse = await fetch(dexUrl,{signal:AbortSignal.timeout(9000)});
  const pairs = await dexResponse.json();
  console.log('[ATH Dex pool probe] HTTP', dexResponse.status,
    'pairs:', Array.isArray(pairs) ? pairs.map(p=>({
      pool: p.pairAddress, dex: p.dexId, marketCap: p.marketCap, price: p.priceUsd,
      liquidity: p.liquidity?.usd, volume5m:p.volume?.m5, volume24h:p.volume?.h24,
      created:p.pairCreatedAt,
    })).slice(0,12) : 'invalid response');
} catch (error) {
  console.warn('[ATH Dex pool probe] unavailable:',error.message);
}
