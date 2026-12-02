// ATH corroboration using a fresh pair-specific DEX Screener response.
// This is deliberately the SAME data provider as the tracker. It detects
// stale/misidentified pair snapshots, but cannot independently prove a DEX
// quote was an on-chain lifetime high.
export const ATH_REQUOTE_MAX_DEVIATION = 0.08;

export async function verifyDexAthQuote(token, candidate, fetcher = globalThis.fetch) {
  const id = String(candidate?.pairAddress || '').trim();
  const chain = String(token?.chain || '').trim();
  if (!id || !/^[a-z0-9]{2,18}$/i.test(chain)) {
    return { verified: false, reason: 'Missing DEX pair identity' };
  }
  const candidatePrice = Number(candidate?.priceUsd);
  const candidateCap = Number(candidate?.marketCap);
  if (!Number.isFinite(candidatePrice) || candidatePrice <= 0 ||
      !Number.isFinite(candidateCap) || candidateCap <= 0) {
    return { verified: false, reason: 'Missing candidate DEX price or market cap' };
  }
  const url = 'https://api.dexscreener.com/latest/dex/pairs/' +
    encodeURIComponent(chain) + '/' + encodeURIComponent(id);
  try {
    const response = await fetcher(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(6500),
    });
    if (!response.ok) return {
      verified: false, reason: 'DEX pair recheck HTTP ' + response.status,
    };
    const data = await response.json();
    const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
    const verifiedPair = pairs.find(p =>
      p?.chainId === chain && p.pairAddress === id &&
      (chain === 'solana' ? p.baseToken?.address === token.address :
        String(p.baseToken?.address || '').toLowerCase() ===
        String(token.address || '').toLowerCase()));
    if (!verifiedPair) {
      return { verified: false, reason: 'Pair or token identity could not be confirmed' };
    }
    const price = Number(verifiedPair.priceUsd);
    const marketCap = Number(verifiedPair.marketCap);
    if (!Number.isFinite(price) || price <= 0 ||
        !Number.isFinite(marketCap) || marketCap <= 0) {
      return { verified: false, reason: 'Confirmed DEX price or market cap missing' };
    }
    const priceDeviation = Math.abs(price / candidatePrice - 1);
    const capDeviation = Math.abs(marketCap / candidateCap - 1);
    const firstImpliedSupply = candidateCap / candidatePrice;
    const freshImpliedSupply = marketCap / price;
    const supplyDeviation = Math.abs(freshImpliedSupply / firstImpliedSupply - 1);
    if (priceDeviation > ATH_REQUOTE_MAX_DEVIATION ||
        capDeviation > ATH_REQUOTE_MAX_DEVIATION ||
        supplyDeviation > 0.05) {
      return {
        verified: false,
        reason: 'Fresh DEX price, market cap or implied supply differs from candidate',
        candidatePrice, price, candidateCap, marketCap,
        priceDeviation, capDeviation, supplyDeviation,
      };
    }
    return {
      verified: true, pair: verifiedPair, price, marketCap,
      candidatePrice, candidateCap, priceDeviation, capDeviation,
      source: 'DEX Screener pair-specific recheck',
    };
  } catch (error) {
    // Do not publish or save a new ATH when this same-source recheck fails.
    return {
      verified: false,
      reason: 'Fresh DEX pair price unavailable: ' +
        String(error?.message || 'error').slice(0, 80),
    };
  }
}
