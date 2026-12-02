const url='https://api.dexscreener.com/latest/dex/pairs/solana/BDBy7jTZzyyJNXBLUddv1aqn3nCYXZRzc2NjekhxVP6D';
const response=await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(10000)});
const json=await response.json();
const pairs=Array.isArray(json.pairs)?json.pairs:[];
const matching=pairs.find(p=>p.chainId==='solana'&&p.pairAddress==='BDBy7jTZzyyJNXBLUddv1aqn3nCYXZRzc2NjekhxVP6D'&&p.baseToken?.address==='8wgwVYMZarRJrhLhhefXTmRFeZ6FmDv8oGJ477WLpump');
console.log('[DEX-only ATH endpoint probe]',JSON.stringify({status:response.status,pairs:pairs.length,
  correctPool:!!matching,price:matching?.priceUsd,marketCap:matching?.marketCap,
  liquidity:matching?.liquidity?.usd}));
if(!response.ok||!matching||!(Number(matching.priceUsd)>0)||!(Number(matching.marketCap)>0))process.exit(1);
