import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchTokenPair, fetchAllPairs } from '../src/dexscreener.js';
import { updateObservedHighs as coreUpdateObservedHighs, updateRugWatch, updateLargeSelloffs,
  saveRefreshState, createStorageEmbed, buildAlertDiagnostics } from '../src/tracker.js';


const updateObservedHighs = coreUpdateObservedHighs;

const ADDRESS = '8wgwVYMZarRJrhLhhefXTmRFeZ6FmDv8oGJ477WLpump';
const STORE='423456789012345678', MSG='523456789012345678';
const ATH='623456789012345678', RUG='723456789012345678',
  SELL='823456789012345678', DASH='923456789012345678';
const clock=minute=>({now:()=>new Date(Date.UTC(2026,11,2,6,minute,0))});
function market({pool='canonical-pool',liq=12000,mc=170070,price=.00017,m5=-4,buys=15,sells=8}={}) {
  return {chainId:'solana',pairAddress:pool,baseToken:{symbol:'STOW',address:ADDRESS},
    priceUsd:String(price),marketCap:mc,liquidity:{usd:liq},
    priceChange:{m5,h1:m5,h6:m5},txns:{
      m5:{buys,sells},h1:{buys,sells},h6:{buys,sells}},
    url:'https://dexscreener.com/solana/demo'};
}
function f({token={chain:'solana',address:ADDRESS,symbol:'STOW',h:170070,a:170070}}={}) {
 const store={config:{version:1,dashboardChannelId:DASH,tokens:[token],
   rugChannelId:RUG,selloffChannelId:SELL,athChannelId:ATH},
   configChannelId:STORE,configMessageId:MSG};
 const messages=[];
 const client={async request(path,opts={}){
   if(path==='/channels/'+STORE+'/messages/'+MSG && opts.method==='PATCH')return {id:MSG};
   if(path==='/channels/'+STORE+'/messages/'+MSG && !opts.method)return null;
   if(opts.method==='POST' &&
      ['/channels/'+ATH+'/messages','/channels/'+RUG+'/messages',
       '/channels/'+SELL+'/messages'].includes(path)){
     messages.push({path,body:opts.body});return {id:'333333333333333333'};
   }
   throw Error('Unexpected request: '+path+' '+opts.method);
 }};
 return {store,client,messages,token};
}
const entry=(fx,p)=>[{token:fx.token,pair:p}];

test('a one-token watchlist always selects the deeper pool even if an old pool is saved',async()=>{
 const canonical=market({pool:'canonical-pool',mc:170070,price:.00017,liq:18000});
 const inflated=market({pool:'different-pool',mc:242870,price:.000243,liq:25000});
 const fetcher=async(url)=>({ok:true,json:async()=>[inflated,canonical]});
 const tracked={chain:'solana',address:ADDRESS,p:'canonical-pool'};
 const one=await fetchTokenPair(tracked,fetcher);
 assert.equal(one.pairAddress,'different-pool');
 assert.equal(one.marketCap,242870);
 const bulk=await fetchAllPairs([tracked],fetcher);
 assert.equal(bulk[0].pair.marketCap,242870);
 assert.equal(bulk[0].athPair.pairAddress,bulk[0].pair.pairAddress);
 const unknown=await fetchTokenPair({chain:'solana',address:ADDRESS},fetcher);
 assert.equal(unknown.pairAddress,'different-pool');
});
test('a saved rug pool never overrides the most liquid pair on the single-token DEX endpoint',async()=>{
 const main=market({pool:'established',liq:8000,mc:120000});
 const secondary=market({pool:'other',liq:9000,mc:240000});
 const tracked={chain:'solana',address:ADDRESS,r:['established',8000,.00012,1790000000,0]};
 const value=await fetchTokenPair(tracked,async()=>({ok:true,json:async()=>[secondary,main]}));
 assert.equal(value.pairAddress,'other');
});

test('STOW-like 42.81% false ATH never posts after a single DEX high reading',async()=>{
 const fx=f(), suspicious=market({mc:242870,price:.000243});
 for (const minute of [37,38]) {
   const seen=await updateObservedHighs(fx.client,fx.store,entry(fx,suspicious),clock(minute));
   assert.equal(seen.alerts,0);
   assert.equal(fx.token.h,170070);
   assert.equal(fx.token.a,170070);
 }
 assert.equal(fx.token.q[3],2);
 assert.equal(fx.messages.length,0);
 const recovered=await updateObservedHighs(fx.client,fx.store,
   entry(fx,market({mc:169000,price:.000169})),clock(39));
 assert.equal(recovered.alerts,0);
 assert.equal(fx.token.h,170070);
 assert.equal(fx.token.q,undefined);
});
test('STOW-like legitimate high still posts after three stable readings',async()=>{
 const fx=f();
 await updateObservedHighs(fx.client,fx.store,entry(fx,market({mc:242870})),clock(37));
 await updateObservedHighs(fx.client,fx.store,entry(fx,market({mc:241000})),clock(38));
 assert.equal(fx.messages.length,0);
 const confirmed=await updateObservedHighs(fx.client,fx.store,
   entry(fx,market({mc:240000})),clock(39));
 assert.equal(confirmed.alerts,1);
 assert.equal(fx.token.h,240000);
 assert.equal(fx.messages[0].path,'/channels/'+ATH+'/messages');
});
test('pool switches require three same-pool readings at the original 5% minimum',async()=>{
 const fx=f();
 fx.token.d=[1796216400,0,1];
 await updateObservedHighs(fx.client,fx.store,entry(fx,market({mc:185000,pool:'new-pool'})),clock(37));
 await updateObservedHighs(fx.client,fx.store,entry(fx,market({mc:184000,pool:'new-pool'})),clock(38));
 assert.equal(fx.messages.length,0);
 assert.equal(fx.token.h,170070);
 fx.token.d=[1796216520,0,0];
 await updateObservedHighs(fx.client,fx.store,entry(fx,market({mc:183000,pool:'new-pool'})),clock(39));
 assert.equal(fx.messages.length,1);
 assert.equal(fx.token.h,183000);
});
test('a large unconfirmed ATH loses confirmation if market cap falls over 10%',async()=>{
 const fx=f();
 await updateObservedHighs(fx.client,fx.store,entry(fx,market({mc:460000})),clock(37));
 assert.equal(fx.messages.length,0);
 assert.equal(fx.token.h,170070);
 const next=await updateObservedHighs(fx.client,fx.store,entry(fx,market({mc:260000})),clock(38));
 assert.equal(next.alerts,0);
 assert.equal(fx.token.q[3],1);
 assert.equal(fx.messages.length,0);
 assert.equal(fx.token.h,170070);
});
test('a false market-cap spike during ATH cooldown never contaminates saved history',async()=>{
 const notified=Math.floor(Date.UTC(2026,11,2,6,30)/1000);
 const fx=f({token:{chain:'solana',address:ADDRESS,symbol:'STOW',
   h:185000,a:185000,t:notified}});
 const first=await updateObservedHighs(fx.client,fx.store,
   entry(fx,market({mc:257970,price:.000258})),clock(37));
 assert.equal(first.alerts,0);
 assert.equal(fx.token.h,185000);
 assert.equal(fx.token.q[3],1);
 await updateObservedHighs(fx.client,fx.store,
   entry(fx,market({mc:167000,price:.000167})),clock(38));
 assert.equal(fx.token.h,185000);
 assert.equal(fx.token.a,185000);
 assert.equal(fx.token.q,undefined);
 assert.equal(fx.messages.length,0);
});
test('DEX market cap without a positive price or pool identifier cannot create a fake high',async()=>{
 const fx=f();
 for(const minute of [37,38,39]){
  const invalid=market({mc:257970,price:0,pool:''});
  const result=await updateObservedHighs(fx.client,fx.store,
    entry(fx,invalid),clock(minute));
  assert.equal(result.alerts,0);
 }
 assert.equal(fx.token.h,170070);
 assert.equal(fx.token.q,undefined);
});
test('rug and selloff detectors use the currently most liquid pool when their conditions are met',async()=>{
 const at=Math.floor(Date.UTC(2026,11,2,6,36)/1000);
 const token={chain:'solana',address:ADDRESS,p:'canonical-pool',symbol:'STOW',
   h:170070,a:170070,r:['canonical-pool',12000,.00017,at,0],
   v:[at,'canonical-pool',.00017,at,.00017,at,.00017,at,.00017]};
 const fx=f({token});
 const alternative=market({pool:'other',liq:1200,price:.000243,mc:242870});
 const actual=market({pool:'canonical-pool',liq:2000,price:.00005,mc:50000,m5:-30,buys:10,sells:35});
 const result=await fetchAllPairs([token],async()=>({ok:true,json:async()=>[alternative,actual]}));
 assert.equal(result[0].pair.pairAddress,'canonical-pool');
 const rug=await updateRugWatch(fx.client,fx.store,result,clock(37));
 const selloff=await updateLargeSelloffs(fx.client,fx.store,result,clock(37));
 assert.equal(rug.rugAlerts,1);
 assert.equal(selloff.selloffAlerts,1);
 assert.deepEqual(fx.messages.map(x=>x.path),
   ['/channels/'+RUG+'/messages','/channels/'+SELL+'/messages']);
});
test('an admin ATH rebaseline takes priority over stale refreshed high values',async()=>{
 const fx=f();
 const corrected={...fx.token,h:140000,a:140000,t:1796216800,z:1796216800000};
 const latest={...fx.store.config,tokens:[corrected]};
 fx.token.h=242870;
 fx.token.a=242870;
 fx.token.t=1796216700;
 fx.token.d=[1796216860,0,0];
 fx.token.q=[1796216700,'canonical-pool',242870];
 fx.client.request=async(path,opts={})=>{
   if(path==='/channels/'+STORE+'/messages/'+MSG && !opts.method)
     return {embeds:[createStorageEmbed(latest)]};
   if(path==='/channels/'+STORE+'/messages/'+MSG && opts.method==='PATCH') return {id:MSG};
   throw Error('Unexpected '+path);
 };
 await saveRefreshState(fx.client,fx.store);
 assert.equal(fx.store.config.tokens[0].h,140000);
 assert.equal(fx.store.config.tokens[0].a,140000);
 assert.equal(fx.store.config.tokens[0].t,1796216800);
 assert.equal(fx.store.config.tokens[0].q,undefined);
 assert.equal(fx.store.config.tokens[0].z,1796216800000);
});


test('STOW high is blocked when another liquid DEX Screener pool reports a materially lower price',async()=>{
 const fx=f();
 const high=market({pool:'pinned-pool',mc:257970,price:.000258,liq:20000});
 const other=market({pool:'other-liquid-pool',mc:170000,price:.00017,liq:9000});
 let fetchCalls=0;
 const fetcher=async()=>{
   fetchCalls++;
   return {ok:true,json:async()=>[high,other]};
 };
 for(const minute of [37,38,39,40]){
   const selected=await fetchTokenPair({...fx.token,p:'pinned-pool'},fetcher);
   assert.equal(selected.pairAddress,'pinned-pool');
   assert.deepEqual(selected._athPoolConsensus,{peers:1,discordant:true});
   const result=await updateObservedHighs(fx.client,fx.store,entry(fx,selected),clock(minute));
   assert.equal(result.alerts,0);
 }
 assert.equal(fetchCalls,4); // one existing DEX request per update, no extra validation fetch
 assert.equal(fx.token.h,170070);
 assert.equal(fx.token.q,undefined);
 assert.equal(fx.messages.length,0);
});

test('a low-liquidity outlier pool is not sufficient to block a valid ATH',async()=>{
 const tracked={chain:'solana',address:ADDRESS,p:'main-pool'};
 const primary=market({pool:'main-pool',mc:200000,price:.00020,liq:20000});
 const dust=market({pool:'dust-pool',mc:650000,price:.00065,liq:25});
 const selected=await fetchTokenPair(tracked,
   async()=>({ok:true,json:async()=>[primary,dust]}));
 assert.deepEqual(selected._athPoolConsensus,{peers:0,discordant:false});
});

test('a similarly priced liquid second pool agrees with the selected ATH price',async()=>{
 const tracked={chain:'solana',address:ADDRESS,p:'main-pool'};
 const primary=market({pool:'main-pool',mc:200000,price:.00020,liq:20000});
 const corroborating=market({pool:'other-pool',mc:190000,price:.00019,liq:12000});
 const selected=await fetchTokenPair(tracked,
   async()=>({ok:true,json:async()=>[primary,corroborating]}));
 assert.deepEqual(selected._athPoolConsensus,{peers:1,discordant:false});
});


test('STOW ATH uses active primary pool from FIRST response, not its old pinned $257K pool',async()=>{
 const tracked={chain:'solana',address:ADDRESS,symbol:'STOW',p:'old-thin-pool',
   h:185000,a:185000,b:185000};
 const fxt=f({token:tracked});
 const old=market({pool:'old-thin-pool',mc:257970,price:.000258,liq:320});
 const active=market({pool:'primary-pumpswap',mc:179800,price:.0001798,liq:29000});
 let apiCalls=0;
 const marketFetcher=async(url)=>{
   apiCalls++;
   assert.match(url,/api\.dexscreener\.com\/token-pairs\/v1\/solana\//);
   return {ok:true,json:async()=>[old,active]};
 };
 for(const minute of [37,38,39]){
   const response=await fetchAllPairs([tracked],marketFetcher);
   assert.equal(response[0].pair.pairAddress,'primary-pumpswap');
   assert.equal(response[0].athPair.pairAddress,'primary-pumpswap');
   assert.equal(response[0].athPair.marketCap,179800);
   const result=await updateObservedHighs(fxt.client,fxt.store,response,clock(minute));
   assert.equal(result.alerts,0);
 }
 assert.equal(apiCalls,3,'exactly one market fetch per minute — no ATH re-query');
 assert.equal(fxt.messages.length,0);
 assert.equal(tracked.h,185000);
 assert.equal(tracked.a,185000);
 assert.equal(tracked.q,undefined);
});

test('ATH pool choice shares one batched DEX request with two tracked tokens',async()=>{
 const otherAddress='So11111111111111111111111111111111111111112';
 const t1={chain:'solana',address:ADDRESS,p:'old-thin-pool'};
 const t2={chain:'solana',address:otherAddress};
 const old=market({pool:'old-thin-pool',mc:257970,price:.000258,liq:400});
 const primary=market({pool:'new-active-pool',mc:185000,price:.000185,liq:30000});
 const unrelated={...market({pool:'other-mint',mc:70000,liq:6000}),
   baseToken:{address:otherAddress,symbol:'OTHER'}};
 let requests=0;
 const response=await fetchAllPairs([t1,t2],async(url)=>{
   requests++;assert.match(url,/api\.dexscreener\.com\/tokens\/v1\/solana\//);
   return {ok:true,json:async()=>[old,primary,unrelated]};
 });
 assert.equal(requests,1);
 assert.equal(response[0].pair.pairAddress,'new-active-pool');
 assert.equal(response[0].athPair.pairAddress,'new-active-pool');
 assert.equal(response[1].athPair.pairAddress,'other-mint');
});

test('confirmed ATH records exact DEX source pool, market cap, price and liquidity for later diagnostics',async()=>{
 const tracked={chain:'solana',address:ADDRESS,symbol:'STOW',p:'old-thin-pool',
   h:185000,a:185000,b:185000};
 const fx=f({token:tracked});
 const old=market({pool:'old-thin-pool',mc:195000,price:.000195,liq:300});
 const primary=market({pool:'primary-pumpswap',mc:202000,price:.000202,liq:29000});
 const originalInfo=console.info; console.info=()=>{};
 try{
  for(const minute of [37,38,39]){
   const entries=await fetchAllPairs([tracked],
     async()=>({ok:true,json:async()=>[old,primary]}));
   await updateObservedHighs(fx.client,fx.store,entries,clock(minute));
  }
 }finally{console.info=originalInfo;}
 assert.equal(fx.messages.length,1);
 assert.match(fx.messages[0].body.embeds[0].description,/\$202\.00K/);
 assert.match(fx.messages[0].body.embeds[0].description,/0\.000202/);
 assert.deepEqual(tracked.y,['primary-pumpswap',.000202,29000]);
 assert.equal(tracked.a,202000);
 assert.equal(tracked.t,Math.floor(Date.UTC(2026,11,2,6,39)/1000));
 const diag=buildAlertDiagnostics(tracked,primary,fx.store.config,
   new Date(Date.UTC(2026,11,2,6,40)));
 assert.match(diag,/Last ATH source/);
 assert.match(diag,/primary-pumpswap/);
 assert.match(diag,/\$202\.00K/);
});

test('a manual ATH rebaseline does not resurrect an old alert-source audit during refresh merge',async()=>{
 const fx=f();
 fx.token.y=['old-pool',.000258,10000];
 fx.token.h=257970; fx.token.a=257970;
 const remote={...fx.store.config,tokens:[{
   ...fx.token,h:185000,a:185000,y:undefined,z:1796217400000,t:1796217400,
 }]};
 fx.client.request=async(path,opts={})=>{
  if(path==='/channels/'+STORE+'/messages/'+MSG && !opts.method)
    return {embeds:[createStorageEmbed(remote)]};
  if(path==='/channels/'+STORE+'/messages/'+MSG && opts.method==='PATCH')return {id:MSG};
  throw Error('Unexpected '+path);
 };
 await saveRefreshState(fx.client,fx.store);
 assert.equal(fx.store.config.tokens[0].y,undefined);
 assert.equal(fx.store.config.tokens[0].h,185000);
});


test('pool migration: selloff follows new highest-liquidity pool immediately and rug starts a fresh baseline',async()=>{
 const baselineTime=Math.floor(Date.UTC(2026,11,2,6,36,0)/1000);
 const tracked={chain:'solana',address:ADDRESS,symbol:'STOW',
   p:'old-pool',h:185000,a:185000,
   r:['old-pool',50000,.0003,baselineTime,0,0,0]};
 const fx=f({token:tracked});
 let calls=0;
 const fetcherFor=pairs=>async url=>{
   calls++;
   assert.match(url,/api\.dexscreener\.com\/token-pairs\/v1\/solana\//);
   return {ok:true,json:async()=>pairs};
 };
 const old=market({pool:'old-pool',liq:800,price:.00003,mc:30000,
   m5:-3,buys:20,sells:5});
 const newMain=market({pool:'new-pool',liq:30000,price:.00017,mc:170000,
   m5:-25,buys:8,sells:40});
 const first=await fetchAllPairs([tracked],fetcherFor([old,newMain]));
 assert.equal(first[0].pair.pairAddress,'new-pool');
 assert.equal(first[0].pair,first[0].athPair);
 const rug=await updateRugWatch(fx.client,fx.store,first,clock(37));
 const sell=await updateLargeSelloffs(fx.client,fx.store,first,clock(37));
 assert.equal(rug.rugAlerts,1,'old pool is compared to its own baseline before switching');
 assert.equal(rug.earlyLiquidityAlerts,0);
 assert.equal(sell.selloffAlerts,0,'new pool must establish its own price baseline');
 assert.equal(tracked.r[0],'new-pool');
 assert.equal(tracked.r[1],30000);
 assert.equal(tracked.r[3],Math.floor(Date.UTC(2026,11,2,6,37,0)/1000));
 assert.deepEqual(fx.messages.map(x=>x.path),['/channels/'+RUG+'/messages']);
 const drainingNew=market({pool:'new-pool',liq:1200,price:.00006,mc:60000,
   m5:-28,buys:5,sells:25});
 const oldNow=market({pool:'old-pool',liq:700,price:.00003,mc:30000});
 const second=await fetchAllPairs([tracked],fetcherFor([oldNow,drainingNew]));
 assert.equal(second[0].pair.pairAddress,'new-pool');
 const detected=await updateRugWatch(fx.client,fx.store,second,clock(38));
 assert.equal((await updateLargeSelloffs(fx.client,fx.store,second,clock(38))).selloffAlerts,1,'actual sampled decline triggers on new pool');
 assert.equal(detected.rugAlerts,0,'one-hour per-token cooldown suppresses repeat');
 assert.equal(calls,2,'one DEX request per minute across rug/selloff/ATH selection');
 assert.deepEqual(fx.messages.map(x=>x.path),
   ['/channels/'+RUG+'/messages','/channels/'+SELL+'/messages']);
});

test('main-pool selection is shared by ATH, rug, selloff, and dashboard entries',async()=>{
 const tracked={chain:'solana',address:ADDRESS,symbol:'STOW',p:'older-pool',
   h:185000,a:185000};
 const fx=f({token:tracked});
 const old=market({pool:'older-pool',liq:1000,mc:257970,price:.000258});
 const main=market({pool:'new-main',liq:28000,mc:178000,price:.000178});
 let calls=0;
 const results=await fetchAllPairs([tracked],async()=>{
   calls++;
   return {ok:true,json:async()=>[old,main]};
 });
 assert.equal(results.length,1);
 assert.equal(results[0].pair.pairAddress,'new-main');
 assert.strictEqual(results[0].pair,results[0].athPair);
 const ath=await updateObservedHighs(fx.client,fx.store,results,clock(37));
 const rug=await updateRugWatch(fx.client,fx.store,results,clock(37));
 const sell=await updateLargeSelloffs(fx.client,fx.store,results,clock(37));
 assert.equal(ath.alerts,0);
 assert.equal(rug.rugAlerts,0);
 assert.equal(sell.selloffAlerts,0);
 assert.equal(calls,1);
 assert.equal(tracked.h,185000);
 assert.equal(tracked.r[0],'new-main');
 assert.deepEqual(fx.messages,[]);
});
