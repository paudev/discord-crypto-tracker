import test from 'node:test';
import assert from 'node:assert/strict';
import { verifySolanaAthPrice, ATH_INDEPENDENT_PRICE_MAX_DEVIATION } from '../src/ath-price.js';
import { updateObservedHighs } from '../src/tracker.js';

const ADDRESS='8wgwVYMZarRJrhLhhefXTmRFeZ6FmDv8oGJ477WLpump';
const ATH='623456789012345678',STORE='423456789012345678',MSG='523456789012345678';
const token=()=>({chain:'solana',address:ADDRESS,symbol:'STOW',h:185000,a:185000,b:185000});
const pair=(mc=257970,price=.000258)=>({
  chainId:'solana',pairAddress:'STOW-live-main-pool',baseToken:{address:ADDRESS,symbol:'STOW'},
  priceUsd:String(price),marketCap:mc,liquidity:{usd:25000},
});
const priceResponse=(price,{cap=null}={})=>({
  ok:true,status:200,json:async()=>({data:{attributes:{
    token_prices:{[ADDRESS]:String(price)},
    market_cap_usd:{[ADDRESS]:cap},
  }}}),
});
const at=m=>({now:()=>new Date(Date.UTC(2026,11,2,10,m,0))});
function fixture(){
 const t=token(),messages=[];
 const store={config:{version:1,dashboardChannelId:'723456789012345678',
    athChannelId:ATH,tokens:[t]},configChannelId:STORE,configMessageId:MSG};
 const client={async request(path,opts={}){
   if(path==='/channels/'+ATH+'/messages'&&opts.method==='POST'){
     messages.push(opts.body);return {id:'123456789012345678'};
   }
   if(path==='/channels/'+STORE+'/messages/'+MSG&&opts.method==='PATCH')return {id:MSG};
   throw Error('Unexpected '+path);
 }};
 return {t,store,client,messages};
}

test('independent verifier reads the free GeckoTerminal Solana token-price endpoint',async()=>{
 let seenUrl='',seenAccept='';
 const res=await verifySolanaAthPrice(token(),pair(185000,.000185),async (url,opts)=>{
   seenUrl=url;seenAccept=opts.headers.Accept;
   return priceResponse(.000184);
 });
 assert.equal(res.verified,true);
 assert.match(seenUrl,/api\.geckoterminal\.com\/api\/v2\/simple\/networks\/solana\/token_price\//);
 assert.match(seenUrl,/include_market_cap=true/);
 assert.match(seenUrl,/mcap_fdv_fallback=false/);
 assert.match(seenAccept,/application\/json/);
 assert.ok(ATH_INDEPENDENT_PRICE_MAX_DEVIATION>0);
});

test('STOW Dex $257.97K at $0.000258 is rejected when independent price is $0.000185',async()=>{
 const res=await verifySolanaAthPrice(token(),pair(),async()=>priceResponse(.000185));
 assert.equal(res.verified,false);
 assert.match(res.reason,/price differs/i);
 assert.ok(res.deviation>0.30);
 assert.equal(res.externalPrice,.000185);
});

test('verified independent market cap rejects a wrong DEX market cap even with matching prices',async()=>{
 const res=await verifySolanaAthPrice(token(),pair(),async()=>priceResponse(.000258,{cap:172000}));
 assert.equal(res.verified,false);
 assert.match(res.reason,/market cap differs/i);
});

test('a missing independent market cap does not substitute FDV; agreeing independent price is accepted',async()=>{
 const res=await verifySolanaAthPrice(token(),pair(),async()=>priceResponse(.000253,{cap:null}));
 assert.equal(res.verified,true);
});

test('failed, missing and malformed GeckoTerminal data block Solana ATH verification',async()=>{
 for(const fetcher of [
   async()=>({ok:false,status:429}),
   async()=>({ok:true,json:async()=>({data:{attributes:{token_prices:{}}}})}),
   async()=>{throw Error('timeout')},
   async()=>({ok:true,json:async()=>({data:{attributes:{token_prices:{[ADDRESS]:'invalid'}}}})}),
 ]){
   const res=await verifySolanaAthPrice(token(),pair(),fetcher);
   assert.equal(res.verified,false);
 }
});

test('the bot still records ETH highs under existing DEX-only safeguards',async()=>{
 const res=await verifySolanaAthPrice({...token(),chain:'ethereum',address:'0x'+'1'.repeat(40)},
   pair(),async()=>{throw Error('should not fetch')});
 assert.equal(res.verified,true);
});

test('STOW repeated $257.97K readings never alert or overwrite $185K when independent feed disagrees',async()=>{
 const f=fixture();
 let verifications=0;
 const fetcher=async ()=>{
   verifications++;
   return priceResponse(.000185);
 };
 const original=console.warn;console.warn=()=>{};
 try{
   for(const minute of [50,51,52]){
     const result=await updateObservedHighs(f.client,f.store,[{token:f.t,pair:pair()}],
       {...at(minute),priceFetcher:fetcher});
     assert.equal(result.alerts,0);
     assert.equal(f.messages.length,0);
     assert.equal(f.t.h,185000);
     assert.equal(f.t.a,185000);
     assert.equal(f.t.b,185000);
   }
   assert.equal(verifications,1); // no extra API requests until the candidate matures
   assert.equal(f.t.q,undefined);
 }finally{console.warn=original;}
});

test('verified STOW ATH still posts when a separate price feed agrees after 3 readings',async()=>{
 const f=fixture();
 const fetcher=async()=>priceResponse(.000253);
 for(const minute of [50,51,52]){
   await updateObservedHighs(f.client,f.store,[{token:f.t,pair:pair()}],
     {...at(minute),priceFetcher:fetcher});
 }
 assert.equal(f.messages.length,1);
 assert.match(f.messages[0].embeds[0].description,/\$257\.97K/);
 assert.match(f.messages[0].embeds[0].description,/\$185\.00K/);
 assert.equal(f.t.h,257970);
});

test('an external 429 blocks the ATH rather than silently falling back to an unverified DEX quote',async()=>{
 const f=fixture();
 const original=console.warn;console.warn=()=>{};
 try{
  for(const minute of [50,51,52])
   await updateObservedHighs(f.client,f.store,[{token:f.t,pair:pair()}],
    {...at(minute),priceFetcher:async()=>({ok:false,status:429})});
  assert.equal(f.messages.length,0);
  assert.equal(f.t.h,185000);
 }finally{console.warn=original;}
});
