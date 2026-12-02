// Independent ATH price check for Solana. DEX Screener is the dashboard feed;
// GeckoTerminal routes through its own on-chain pool selection for the token.
// This is invoked ONLY after minute-scale ATH confirmation, not each refresh.
export const ATH_INDEPENDENT_PRICE_MAX_DEVIATION = 0.12;

export async function verifySolanaAthPrice(token, pair, fetcher = globalThis.fetch) {
  if (token.chain !== 'solana') return { verified: true, source: 'DEX observations only' };
  const dexPrice = Number(pair?.priceUsd);
  if (!Number.isFinite(dexPrice) || dexPrice <= 0) {
    return { verified: false, reason: 'DEX price missing' };
  }
  const address = String(token.address || '');
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    return { verified: false, reason: 'Invalid Solana mint' };
  }
  const url = 'https://api.geckoterminal.com/api/v2/simple/networks/solana/token_price/' +
    encodeURIComponent(address) + '?include_market_cap=true&mcap_fdv_fallback=false';
  try {
    const response = await fetcher(url, {
      headers: { Accept: 'application/json;version=20230203' },
      signal: AbortSignal.timeout(5500),
    });
    if (!response.ok) {
      return { verified: false, reason: 'GeckoTerminal HTTP ' + response.status };
    }
    const body = await response.json();
    const prices = body?.data?.attributes?.token_prices;
    const externalPrice = Number(prices?.[address]);
    if (!Number.isFinite(externalPrice) || externalPrice <= 0) {
      return { verified: false, reason: 'Independent token price unavailable' };
    }
    // Use relative deviation with respect to the independent reference;
    // an inflated DEX quote can never pass by using its own higher denominator.
    const deviation = Math.abs(dexPrice / externalPrice - 1);
    if (deviation > ATH_INDEPENDENT_PRICE_MAX_DEVIATION) {
      return { verified: false, reason: 'DEX price differs from independent token price',
        dexPrice, externalPrice, deviation };
    }
    // CoinGecko can return null for a market cap whose circulating supply is
    // unverified. Do not substitute FDV or mistake null for a true zero.
    const externalMarketCapRaw = body?.data?.attributes?.market_cap_usd?.[address];
    if (externalMarketCapRaw != null && externalMarketCapRaw !== '') {
      const externalMarketCap = Number(externalMarketCapRaw);
      const dexMarketCap = Number(pair?.marketCap);
      if (Number.isFinite(externalMarketCap) && externalMarketCap > 0 &&
          Number.isFinite(dexMarketCap) && dexMarketCap > 0 &&
          Math.abs(dexMarketCap / externalMarketCap - 1) > 0.20) {
        return { verified: false, reason: 'DEX market cap differs from independent market cap',
          dexPrice, externalPrice, externalMarketCap };
      }
    }
    return { verified: true, source: 'GeckoTerminal', dexPrice, externalPrice, deviation };
  } catch (error) {
    // Never send a public "verified ATH" if the independent check fails.
    return { verified: false, reason: 'Independent price check unavailable: ' +
      String(error?.message || 'error').slice(0, 80) };
  }
}
