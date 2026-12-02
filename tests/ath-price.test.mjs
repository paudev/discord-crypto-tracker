import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDexAthQuote, ATH_REQUOTE_MAX_DEVIATION } from '../src/ath-price.js';
import { updateObservedHighs } from '../src/tracker.js';

const ADDRESS='8wgwVYMZarRJrhLhhefXTmRFeZ6FmDv8oGJ477WLpump';
const ATH='623456789012345678', STORE='423456789012345678', MSG='523456789012345678';
const token=()=>({chain:'solana',address:ADDRESS,symbol:'STOW',h:185000,a:185000,b:185000});
const pair=(mc=257970,price=.000258)=>({
  chainId:'solana',pairAddress:'STOW-live-main-pool',
  baseToken:{address:ADDRESS,symbol:'STOW'},
  priceUsd:String(price),marketCap:mc,liquidity:{usd:25000},
  url:'https://dexscreener.com/solana/demo',
});
const dexResponse=(p,{status=200}={})=>({
  ok:status===200,status,json:async()=>({schemaVersion:'1.0.0',pairs:p==null?[]:[p]}),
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

test('verification uses only DEX Screener and re-queries the exact pool',async()=>{
 let seenUrl='';
 const original=pair(200000,.0002);
 const result=await verifyDexAthQuote(token(),original,async(url,opts)=>{
   seenUrl=url;
   assert.equal(opts.headers.Accept,'application/json');
   return dexResponse(pair(199000,.000199));
 });
 assert.equal(result.verified,true);
 assert.equal(result.source,'DEX Screener pair-specific recheck');
 assert.match(seenUrl,/^https:\/\/api\.dexscreener\.com\/latest\/dex\/pairs\/solana\/STOW-live-main-pool$/);
 assert.ok(ATH_REQUOTE_MAX_DEVIATION < 0.1);
 assert.equal(result.marketCap,199000);
 assert.equal(result.price,.000199);
});

test('STOW $257.97K is rejected when fresh DEX price returns to $0.00018',async()=>{
 const result=await verifyDexAthQuote(token(),pair(),
    async()=>dexResponse(pair(179800,.0001798)));
 assert.equal(result.verified,false);
 assert.match(result.reason,/fresh DEX price/i);
 assert.ok(result.priceDeviation > 0.30);
 assert.equal(result.candidateCap,257970);
 assert.equal(result.marketCap,179800);
});

test('wrong token, wrong pool, and missing pair response are never treated as verified',async()=>{
 for(const returned of [
   {...pair(),pairAddress:'unexpected-pool'},
   {...pair(),baseToken:{address:'So11111111111111111111111111111111111111112',symbol:'SOL'}},
   {...pair(),chainId:'ethereum'},
   null,
 ]){
   const result=await verifyDexAthQuote(token(),pair(),async()=>dexResponse(returned));
   assert.equal(result.verified,false);
   assert.match(result.reason,/identity/i);
 }
});

test('price change and market-cap change must each agree within eight percent',async()=>{
 for(const fresh of [
   pair(257970,.00030),    // price changed with no corresponding cap update
   pair(300000,.000258),   // cap changed with no price update
   pair(257970,.00024),    // price moved >8%
 ]){
   const result=await verifyDexAthQuote(token(),pair(),async()=>dexResponse(fresh));
   assert.equal(result.verified,false);
 }
 const tolerable=await verifyDexAthQuote(token(),pair(),
   async()=>dexResponse(pair(255000,.000255)));
 assert.equal(tolerable.verified,true);
});

test('failed, malformed and missing DEX pair rechecks fail closed',async()=>{
 for(const fetcher of [
   async()=>({ok:false,status:429}),
   async()=>({ok:true,json:async()=>({pairs:'invalid'})}),
   async()=>{throw Error('timeout')},
   async()=>dexResponse({...pair(),priceUsd:'oops'}),
   async()=>dexResponse({...pair(),marketCap:null}),
 ]){
   const result=await verifyDexAthQuote(token(),pair(),fetcher);
   assert.equal(result.verified,false);
 }
});

test('repeated STOW $257.97K from token endpoint never posts if fresh DEX pair quote contradicts it',async()=>{
 const f=fixture();let checks=0;
 const original=console.warn;console.warn=()=>{};
 try{
  for(const minute of [50,51,52]){
   const result=await updateObservedHighs(f.client,f.store,[{token:f.t,pair:pair()}],
      {...at(minute),priceFetcher:async()=>{checks++;return dexResponse(pair(179800,.0001798))}});
   assert.equal(result.alerts,0);
   assert.equal(f.messages.length,0);
   assert.equal(f.t.h,185000);
   assert.equal(f.t.a,185000);
  }
  assert.equal(checks,1);
  assert.equal(f.t.q,undefined);
 }finally{console.warn=original;}
});

test('a confirmed legitimate STOW high uses the FRESH price and cap, not the candidate values',async()=>{
 const f=fixture();const original=console.info;console.info=()=>{};
 try{
  for(const minute of [50,51,52]){
   await updateObservedHighs(f.client,f.store,[{token:f.t,pair:pair(200000,.00020)}],
      {...at(minute),priceFetcher:async()=>dexResponse(pair(196000,.000196))});
  }
  assert.equal(f.messages.length,1);
  assert.equal(f.t.h,196000);
  assert.equal(f.t.a,196000);
  assert.match(f.messages[0].embeds[0].description,/\$196\.00K/);
  assert.match(f.messages[0].embeds[0].description,/\$185\.00K/);
  assert.match(f.messages[0].embeds[0].description,/0\.000196/);
 }finally{console.info=original;}
});

test('fresh quote below 5 percent gain does not notify even when candidate is 8 percent higher',async()=>{
 const f=fixture();
 for(const minute of [50,51,52]){
  await updateObservedHighs(f.client,f.store,[{token:f.t,pair:pair(199800,.0001998)}],
    {...at(minute),priceFetcher:async()=>dexResponse(pair(192000,.000192))});
 }
 assert.equal(f.messages.length,0);
 assert.equal(f.t.h,192000); // Confirmed, but only a +3.78% gain over manual ATH.
 assert.equal(f.t.a,185000);
});

test('same provider pair recheck fails closed on HTTP 429 and preserves the stored ATH',async()=>{
 const f=fixture();
 const orig=console.warn;console.warn=()=>{};
 try{
  for(const minute of [50,51,52]){
   await updateObservedHighs(f.client,f.store,[{token:f.t,pair:pair()}],
     {...at(minute),priceFetcher:async()=>({ok:false,status:429})});
  }
  assert.equal(f.messages.length,0);
  assert.equal(f.t.h,185000);
 }finally{console.warn=orig;}
});
