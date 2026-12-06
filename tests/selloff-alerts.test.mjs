import test from 'node:test';
import assert from 'node:assert/strict';
import { createSelloffAlertEmbed, createStorageEmbed, detectLargeSelloff as detectThresholds,
  parseConfig, serializeConfig, updateLargeSelloffs, publishDashboard, createStoragePayload } from '../src/tracker.js';
const detectLargeSelloff=pair=>detectThresholds(pair,pair?.priceChange);


const SOL = 'So11111111111111111111111111111111111111112';
const DATA = '423456789012345678', STORE_MESSAGE = '523456789012345678';
const DASH = '723456789012345678', SELLOFF = '823456789012345678';
const RUG = '923456789012345678', ATH = '623456789012345678';
const at = minutes => ({ now: () => new Date(Date.UTC(2026,10,28,0,minutes,0)) });

function market({m5=-23,h1=-9,m5buys=12,m5sells=38,h1buys=60,h1sells=80}={}) {
  return {
    chainId:'solana', pairAddress:'sample-pool', baseToken:{address:SOL,symbol:'DREAD'},
    priceUsd:'0.000031', marketCap:42000, liquidity:{usd:24000},
    priceChange:{m5,h1},
    txns:{m5:{buys:m5buys,sells:m5sells},h1:{buys:h1buys,sells:h1sells}},
    url:'https://dexscreener.com/solana/dread',
  };
}
function fixture({enabled=true,fail=false,token={},channel=SELLOFF}={}) {
  const t={chain:'solana',address:SOL,symbol:'DREAD',...token};
  const store={config:{version:1,dashboardChannelId:DASH,dashboardMessageId:null,
    rugChannelId:RUG,athChannelId:ATH,selloffChannelId:enabled?channel:null,tokens:[t]},
    configChannelId:DATA,configMessageId:STORE_MESSAGE};
  const messages=[],saves=[];
  const client={async request(path,options={}) {
    if(path==='/channels/'+DATA+'/messages/'+STORE_MESSAGE && options.method==='PATCH') {
      saves.push(options.body);return {id:STORE_MESSAGE};
    }
    if(path==='/channels/'+channel+'/messages' && options.method==='POST') {
      if(fail)throw Error('Discord missing permission');
      messages.push({path,body:options.body});return {id:'111111111111111111'};
    }
    throw Error('Unexpected request '+path);
  }};
  return {store,client,messages,saves,token:t,setFail(v){fail=v}};
}
function entries(f,pair){return [{token:f.token,pair}];}
async function seed(f,minute=-1,price=0.00004,pool='sample-pool'){
  await updateLargeSelloffs(f.client,f.store,entries(f,{...market(),priceUsd:price,pairAddress:pool}),at(minute));
}

test('5-minute rapid selloff requires 15% fall, at least three trades and one sell',()=>{
  const signal=detectLargeSelloff(market({m5:-20,m5buys:7,m5sells:14}));
  assert.deepEqual(signal,{window:'m5',priceChange:-20,buys:7,sells:14});
  assert.equal(detectLargeSelloff(market({m5:-14.99})),null);
  assert.equal(detectLargeSelloff(market({m5:-21,m5buys:1,m5sells:1})),null);
  assert.equal(detectLargeSelloff(market({m5:-21,m5buys:3,m5sells:0})),null);
});

test('1-hour sustained selloff catches prolonged selling without 5-minute collapse',()=>{
  const signal=detectLargeSelloff(market({m5:-3,h1:-35,h1buys:15,h1sells:35}));
  assert.deepEqual(signal,{window:'h1',priceChange:-35,buys:15,sells:35});
  assert.equal(detectLargeSelloff(market({m5:-3,h1:-24.9,h1buys:10,h1sells:90})),null);
  assert.equal(detectLargeSelloff(market({m5:-3,h1:-36,h1buys:2,h1sells:2})),null);
});

test('missing or invalid data and high sell counts without a price collapse do not trigger',()=>{
  const base=market({m5:-6,h1:-8,m5buys:3,m5sells:850,h1buys:3,h1sells:900});
  assert.equal(detectLargeSelloff(base),null);
  assert.equal(detectLargeSelloff(null),null);
  assert.equal(detectLargeSelloff({...base,priceChange:null}),null);
  assert.equal(detectLargeSelloff({...market(),txns:{h1:{buys:3,sells:40}}}),null);
  assert.equal(detectLargeSelloff({...market(),txns:{m5:{buys:null,sells:40}}}),null);
  assert.equal(detectLargeSelloff({...market(),txns:{m5:{buys:0,sells:'bad'}}}),null);
  assert.equal(detectLargeSelloff({...market(),txns:{m5:{buys:0,sells:-24}}}),null);
  assert.equal(detectLargeSelloff({...market(),txns:{m5:{buys:0,sells:2}}}),null);
  assert.deepEqual(detectLargeSelloff(market({m5buys:0,m5sells:25})),
    {window:'m5',priceChange:-23,buys:0,sells:25});
});

test('selloff alerts are independent from the rug/ATH channel and honor cooldown',async()=>{
  const f=fixture();
  await seed(f);
  const first=await updateLargeSelloffs(f.client,f.store,entries(f,market()),at(0));
  assert.deepEqual(first,{selloffAlerts:1,selloffEnabled:true});
  assert.equal(f.messages.length,1);
  assert.equal(f.messages[0].path,'/channels/'+SELLOFF+'/messages');
  assert.equal(f.messages[0].body.embeds[0].title,'🟥 Large Selloff Detected');
  assert.deepEqual(f.messages[0].body.allowed_mentions.parse,[]);
  assert.equal(f.store.config.rugChannelId,RUG);
  assert.equal(f.store.config.athChannelId,ATH);
  await seed(f,58);
  const silent=await updateLargeSelloffs(f.client,f.store,entries(f,market()),at(59));
  assert.equal(silent.selloffAlerts,0);
  assert.equal(f.messages.length,1);
  const again=await updateLargeSelloffs(f.client,f.store,entries(f,market()),at(60));
  assert.equal(again.selloffAlerts,1);
  assert.equal(f.messages.length,2);
  assert.ok(f.token.s>0);
});

test('failed alert keeps cooldown free for next-minute retry',async()=>{
  const f=fixture({fail:true});
  await seed(f);
  const original=console.error;console.error=()=>{};
  try {
    const first=await updateLargeSelloffs(f.client,f.store,entries(f,market()),at(0));
    assert.equal(first.selloffAlerts,0);
    assert.equal(f.token.s,undefined);
  }finally{console.error=original;}
  f.setFail(false);
  const retry=await updateLargeSelloffs(f.client,f.store,entries(f,market()),at(1));
  assert.equal(retry.selloffAlerts,1);
  assert.equal(f.messages.length,1);
});

test('disabled selloff alerts never post or alter saved samples',async()=>{
  const f=fixture({enabled:false,token:{r:['pool',12000,0.1,1790000000,0]}});
  const before=JSON.stringify(f.store.config);
  assert.deepEqual(await updateLargeSelloffs(f.client,f.store,entries(f,market()),at(0)),
    {selloffAlerts:0,selloffEnabled:false});
  assert.equal(JSON.stringify(f.store.config),before);
  assert.equal(f.saves.length,0);
});

test('can deliberately share rug channel, without changing liquidity alerts',async()=>{
  const f=fixture({channel:RUG});
  await seed(f);
  const result=await updateLargeSelloffs(f.client,f.store,entries(f,market()),at(0));
  assert.equal(result.selloffAlerts,1);
  assert.equal(f.messages[0].path,'/channels/'+RUG+'/messages');
});

test('live selloff card includes true rolling window, buys/sells, chart and safety explanation',()=>{
  const pair=market({m5:0,h1:-39,h1buys:25,h1sells:75});
  const signal=detectLargeSelloff(pair);
  const embed=createSelloffAlertEmbed({chain:'solana',address:SOL,symbol:'DREAD'},pair,signal,new Date('2026-11-28T00:00:00Z'));
  assert.match(embed.description,/Price change \(1 hour\): \*\*-39\.00%\*\*/);
  assert.match(embed.description,/Buys: \*\*25\*\* · Sells: \*\*75\*\*/);
  assert.match(embed.description,/3\.00×/);
  assert.match(embed.description,/View chart/);
  assert.match(embed.footer.text,/not USD volume/i);
  assert.match(embed.footer.text,/Not proof of a rug/);
  assert.equal(embed.timestamp,'2026-11-28T00:00:00.000Z');
});

test('25 token configuration with independent channels and selloff timestamps round-trips',()=>{
  const chars='123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const tokens=Array.from({length:25},(_,i)=>({
    chain:'solana',address:SOL.slice(0,-1)+chars[i],symbol:'COIN'+i,
    h:42000+i,a:42000+i,t:1760000000,r:['pool'+i,22000,0.00001,1760000000,0],
    s:1790000000,
  }));
  const cfg={version:1,dashboardChannelId:DASH,rugChannelId:RUG,athChannelId:ATH,
    selloffChannelId:SELLOFF,tokens};
  const embed=createStorageEmbed(cfg);
  assert.ok(embed.description.length<=4096);
  assert.deepEqual(parseConfig({embeds:[embed]}),cfg);
  assert.deepEqual(parseConfig(serializeConfig(cfg)),cfg);
});

test('normal dashboard refresh reuses existing API response for selloff alerts',async()=>{
  const f=fixture();
  f.store.config.athChannelId=null;
  f.store.config.rugChannelId=null;
  f.client.request=async function(path,options={}) {
    if(path==='/channels/'+DATA+'/messages/'+STORE_MESSAGE && options.method==='PATCH')return {id:STORE_MESSAGE};
    if(path==='/channels/'+SELLOFF+'/messages' && options.method==='POST'){
      f.messages.push({path,body:options.body});return {id:'111111111111111111'};
    }
    if(path==='/channels/'+DASH+'/messages' && options.method==='POST')return {id:'222222222222222222'};
    throw Error('Unexpected '+path);
  };
  await seed(f);
  let lookups=0;
  const fetcher=async()=>{lookups++;return {ok:true,json:async()=>[market()]};};
  const result=await publishDashboard(f.client,f.store,{fetcher,now:at(0).now});
  assert.equal(lookups,1);
  assert.equal(result.selloffAlerts,1);
  assert.equal(result.selloffEnabled,true);
  assert.equal(f.messages.length,1);
});

test('single whale sell triggers but extreme drops with zero or missing sells do not',()=>{
  assert.equal(detectLargeSelloff(market({m5:-25,m5buys:0,m5sells:1})).window,'m5');
  assert.equal(detectLargeSelloff(market({m5:-15,m5buys:2,m5sells:1})).window,'m5');
  assert.equal(detectLargeSelloff(market({m5:-27.82,m5buys:1,m5sells:0})),null);
  assert.equal(detectLargeSelloff({...market({m5:-25}),txns:null}),null);
  assert.equal(detectLargeSelloff({...market({m5:-27.82}),txns:{m5:{buys:1,sells:null}}}),null);
});

test('DREAD false 27.82% report ignored even with sells; actual sampled decline is used',async()=>{
  const f=fixture();
  await seed(f,0,0.00001487);
  const fake={...market({m5:-27.82,m5buys:1,m5sells:0}),priceUsd:0.00001487};
  assert.equal((await updateLargeSelloffs(f.client,f.store,entries(f,fake),at(1))).selloffAlerts,0);
  assert.equal((await updateLargeSelloffs(f.client,f.store,entries(f,{...fake,txns:{m5:{buys:1,sells:5}}}),at(2))).selloffAlerts,0);
  const real={...market({m5:0,m5buys:0,m5sells:1}),priceUsd:0.000010};
  assert.equal((await updateLargeSelloffs(f.client,f.store,entries(f,real),at(3))).selloffAlerts,1);
  assert.match(f.messages[0].body.embeds[0].description,/-32\.75%/);
  assert.match(f.messages[0].body.embeds[0].description,/Sampled over/);
});
test('pool switch, missing sample, or long gap cannot fabricate a decline',async()=>{
  const f=fixture();
  await seed(f,0,0.00004);
  const low={...market({m5:-50,m5buys:0,m5sells:8}),priceUsd:0.00001,pairAddress:'new-pool'};
  assert.equal((await updateLargeSelloffs(f.client,f.store,entries(f,low),at(1))).selloffAlerts,0);
  assert.equal((await updateLargeSelloffs(f.client,f.store,entries(f,null),at(2))).selloffAlerts,0);
  assert.equal((await updateLargeSelloffs(f.client,f.store,entries(f,{...low,priceUsd:0.000001}),at(3))).selloffAlerts,0);
  assert.equal((await updateLargeSelloffs(f.client,f.store,entries(f,{...low,priceUsd:0.0000001}),at(10))).selloffAlerts,0);
});
test('sampled anchors round-trip in the same private message at full token capacity',()=>{
  const chars='123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const tokens=Array.from({length:25},(_,i)=>({chain:'solana',address:SOL.slice(0,-1)+chars[i],
    symbol:'T'+i,p:'pool-'+i,v:[1795824000,'pool-'+i,.001+i*.00001,1795823940,.002,1795820400,.003,1795802400,.004]}));
  const config={version:1,dashboardChannelId:DASH,selloffChannelId:SELLOFF,tokens};
  const body=createStoragePayload(config);
  assert.ok(body.content.length<=2000);
  assert.deepEqual(parseConfig(body),config);
});

test('staggered backup retains 5-minute price evidence when the older high expires',async()=>{
  const f=fixture();
  await seed(f,0,.00002);
  for(let m=1;m<=5;m++)await seed(f,m,.000019);
  assert.equal(f.messages.length,0);
  await seed(f,6,.000015);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0].body.embeds[0].description,/Sampled over/);
});
test('staggered 1h/6h references survive primary expiry with actual sampled declines',async()=>{
  const f=fixture();
  const price=(p,buys=10,sells=20)=>({...market({m5:0,h1:0}),priceUsd:p,
    txns:{m5:{buys:0,sells:0},h1:{buys,sells},h6:{buys,sells}}});
  await updateLargeSelloffs(f.client,f.store,entries(f,price(.00004)),at(0));
  for(let m=1;m<=60;m++)await updateLargeSelloffs(f.client,f.store,entries(f,price(.000038)),at(m));
  const result=await updateLargeSelloffs(f.client,f.store,entries(f,price(.000028)),at(61));
  assert.equal(result.selloffAlerts,1);
  assert.match(f.messages[0].body.embeds[0].description,/within 1 hour/);
  const g=fixture();
  await updateLargeSelloffs(g.client,g.store,entries(g,price(.00004)),at(0));
  for(let m=1;m<=360;m++)await updateLargeSelloffs(g.client,g.store,entries(g,price(.000038)),at(m));
  // Suppress the 1h rule so the 6h reference must provide the evidence.
  const low=price(.000022);low.txns.h1={buys:0,sells:0};
  assert.equal((await updateLargeSelloffs(g.client,g.store,entries(g,low),at(361))).selloffAlerts,1);
  assert.match(g.messages[0].body.embeds[0].description,/within 6 hours/);
});
test('V2 fixed-size sidecar holds 25 tokens with six price references and rug backup',()=>{
  const chars='123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const tokens=Array.from({length:25},(_,i)=>{
    const p='pool-'+i,ts=1795824000,price=Math.fround(.001+i*.00001);
    return {chain:'solana',address:SOL.slice(0,-1)+chars[i],symbol:'T'+i,p,
      r:[p,12000,price,ts-800,0,0,0],w:[ts-450,Math.fround(10000+i),price],
      v:[ts,p,price,ts-240,price,ts-3000,price,ts-20000,price,
        ts-60,price,ts-1200,price,ts-10000,price]};
  });
  const config={version:1,dashboardChannelId:DASH,selloffChannelId:SELLOFF,tokens};
  const body=createStoragePayload(config);
  assert.ok(body.content.length<=2000);
  assert.deepEqual(parseConfig(body),config);
});
