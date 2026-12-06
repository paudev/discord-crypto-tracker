import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupStores, createStorageEmbed, loadStore, publishDashboard, saveStore, selectStorageChannel, serializeConfig, updateObservedHighs } from '../src/tracker.js';
import { executeTrackerCommand, syncTrackerCommandsIfNeeded } from '../src/commands.js';

const GUILD = '123456789012345678';
const APP = '223456789012345678';
const GENERAL = '323456789012345678';
const PRIVATE = '423456789012345678';
const SOL = 'So11111111111111111111111111111111111111112';
let nextId = 100000000000000000n;
function createFakeDiscord() {
  const channels = [{ id: GENERAL, name: 'prices', type: 0 },
    { id: PRIVATE, name: 'crypto-tracker-data', type: 0, topic: '', permission_overwrites: [{ id: GUILD, type: 0, deny: '1024', allow: '0' }] }];
  const messages = new Map();
  const log = [];
  function messagesFor(channelId) { return messages.get(channelId) || []; }
  function id() { nextId += 1n; return String(nextId); }
  return {
    channels, messages, log,
    async request(path, options = {}) {
      const method = options.method ?? 'GET';
      log.push({ path, method, body: options.body });
      if (path === `/guilds/${GUILD}/channels` && method === 'GET') return channels;
      if (path === `/guilds/${GUILD}/channels` && method === 'POST') throw Error('Auto-creating data channels is forbidden');
      let m = path.match(/^\/channels\/(\d+)\/messages\?limit=100$/);
      if (m && method === 'GET') return messagesFor(m[1]);
      m = path.match(/^\/channels\/(\d+)$/);
      if (m && method === 'PATCH') {
        const channel = channels.find(x => x.id === m[1]);
        if (!channel) throw Error('Missing channel');
        Object.assign(channel, options.body);
        return channel;
      }
      if (m && method === 'DELETE') {
        const index = channels.findIndex(x => x.id === m[1]);
        if (index !== -1) channels.splice(index, 1);
        return {};
      }
      m = path.match(/^\/channels\/(\d+)\/messages$/);
      if (m && method === 'POST') {
        const item = { ...options.body, id: id() };
        messages.set(m[1], [item, ...messagesFor(m[1])]);
        return item;
      }
      m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/);
      if (m && method === 'PATCH') {
        const old = messagesFor(m[1]).find(x => x.id === m[2]);
        if (!old) return null;
        Object.assign(old, options.body);
        return old;
      }
      if (m && method === 'DELETE') return {};
      throw Error(`Unsupported Discord request: ${method} ${path}`);
    },
  };
}
function pairResponse(url) {
  const u = String(url);
  assert.match(u, /api\.dexscreener\.com/);
  return { ok: true, json: async () => [{ chainId: 'solana', baseToken: { address: SOL, symbol: 'SOL' }, priceUsd: '125', liquidity: { usd: 90000 }, priceChange: { m5: 1, h24: 2 } }] };
}
function interaction(sub, options = []) {
  return { guild_id: GUILD, channel_id: GENERAL, member: { permissions: '32' }, data: { options: [{ name: sub, options }] } };
}
function opt(name, value) { return { name, value }; }

test('storage selection uses existing channel without creating duplicates and preserves dashboard', async () => {
  const client = createFakeDiscord();
  const missing = await executeTrackerCommand({ interaction: interaction('add', [opt('chain', 'solana'), opt('address', SOL)]), client, applicationId: APP, fetcher: pairResponse });
  assert.match(missing, /No data channel configured/);
  const chosen = await executeTrackerCommand({ interaction: interaction('storage', [opt('target', PRIVATE)]), client, applicationId: APP });
  assert.match(chosen, /Storage set/);
  const add = await executeTrackerCommand({ interaction: interaction('add', [opt('chain', 'solana'), opt('address', SOL)]), client, applicationId: APP, fetcher: pairResponse });
  assert.match(add, /Added/);
  const configChannel = client.channels.find(x => x.id === PRIVATE);
  assert.equal(configChannel.permission_overwrites[0].deny, '1024');
  assert.equal(configChannel.permission_overwrites.length, 1);
  assert.equal(client.log.filter(x => x.path === `/guilds/${GUILD}/channels` && x.method === 'POST').length, 0);
  let state = await loadStore(client, GUILD);
  assert.equal(state.config.tokens.length, 1);
  assert.equal(state.config.tokens[0].address, SOL);
  assert.equal(client.messages.get(GENERAL).length, 1);
  const duplicate = await executeTrackerCommand({ interaction: interaction('add', [opt('chain', 'solana'), opt('address', SOL)]), client, applicationId: APP, fetcher: pairResponse });
  assert.match(duplicate, /already/);
  const listing = await executeTrackerCommand({ interaction: interaction('list'), client, applicationId: APP });
  assert.match(listing, /1\/25/);
  const removed = await executeTrackerCommand({ interaction: interaction('remove', [opt('address', SOL)]), client, applicationId: APP });
  assert.match(removed, /Removed/);
  state = await loadStore(client, GUILD);
  assert.equal(state.config.tokens.length, 0);
  assert.equal(client.messages.get(GENERAL).length, 1);
});

test('refresh edits existing dashboard instead of spamming channels', async () => {
  const client = createFakeDiscord();
  const state = await selectStorageChannel(client, { guildId: GUILD, targetId: PRIVATE, fallbackDashboardChannelId: GENERAL });
  const stored = await loadStore(client, GUILD);
  stored.config.tokens = [{ chain: 'solana', address: SOL }];
  await publishDashboard(client, stored, { fetcher: pairResponse });
  await publishDashboard(client, stored, { fetcher: pairResponse });
  assert.equal(client.messages.get(GENERAL).length, 1);
  assert.equal(client.log.filter(x => x.method === 'PATCH' && x.path.startsWith(`/channels/${GENERAL}`)).length, 1);
});


test('selecting a private storage channel does not overwrite categories or role permissions', async () => {
  const client = createFakeDiscord();
  const storage = client.channels.find(c => c.id === PRIVATE);
  storage.parent_id = '523456789012345678';
  const perms = JSON.stringify(storage.permission_overwrites);
  const chosen = await executeTrackerCommand({ interaction: interaction('storage', [opt('target', PRIVATE)]),
    client, applicationId: APP });
  assert.match(chosen, /Storage set/);
  assert.equal(storage.parent_id, '523456789012345678');
  assert.equal(JSON.stringify(storage.permission_overwrites), perms);
  storage.name = 'my-secret-storage';
  const afterRename = await loadStore(client, GUILD);
  assert.equal(afterRename.configChannelId, PRIVATE);
});

test('cleanup preserves tracked tokens and only deletes safe redundant channels on explicit command', async () => {
  const client = createFakeDiscord();
  const duplicateId = '623456789012345678';
  const duplicate = { id: duplicateId, name: 'crypto-tracker-data', type: 0,
    topic: 'Private machine-readable watchlist for the Discord Crypto Tracker bot. Do not remove this channel.' };
  client.channels.push(duplicate);
  const oldConfig = { version: 1, dashboardChannelId: GENERAL, dashboardMessageId: null,
    tokens: [{ chain: 'solana', address: SOL }] };
  client.messages.set(duplicateId, [{ id: '723456789012345678', content: serializeConfig(oldConfig) }]);
  const chosen = await selectStorageChannel(client, { guildId: GUILD, targetId: PRIVATE, fallbackDashboardChannelId: GENERAL });
  assert.equal(chosen.tokens, 1);
  assert.equal(client.channels.length, 3);
  const result = await cleanupStores(client, GUILD);
  assert.deepEqual(result.removed, [duplicateId]);
  assert.equal(client.channels.length, 2);
  assert.equal((await loadStore(client, GUILD)).config.tokens.length, 1);
  assert.equal(client.log.filter(x => x.path === `/channels/${duplicateId}` && x.method === 'DELETE').length, 1);
});

test('storage selection rejects channels with unrelated messages, preserving existing configuration', async () => {
  const client = createFakeDiscord();
  client.messages.set(PRIVATE, [{ id: '823456789012345678', content: 'A normal human message' }]);
  await assert.rejects(selectStorageChannel(client, {
    guildId: GUILD, targetId: PRIVATE, fallbackDashboardChannelId: GENERAL,
  }), /contains other messages/);
  assert.equal(client.log.filter(x => x.method === 'DELETE').length, 0);
});

test('storage command explains when required target channel was not selected', async () => {
  const client = createFakeDiscord();
  const result = await executeTrackerCommand({ interaction: interaction('storage', []), client, applicationId: APP });
  assert.match(result, /No channel selected/);
  assert.equal(client.log.some(x => x.method === 'POST'), false);
});

test('storage falls back to a direct Discord channel lookup when guild listing omits it', async () => {
  const client = createFakeDiscord();
  const original = client.request.bind(client);
  const proxy = {
    ...client,
    async request(path, options) {
      if (path === `/guilds/${GUILD}/channels`) return client.channels.filter(x => x.id !== PRIVATE);
      if (path === `/channels/${PRIVATE}` && (options?.method || 'GET') === 'GET') {
        return { ...client.channels.find(x => x.id === PRIVATE), guild_id: GUILD };
      }
      return original(path, options);
    },
  };
  const result = await selectStorageChannel(proxy, {
    guildId: GUILD, targetId: PRIVATE, fallbackDashboardChannelId: GENERAL,
  });
  assert.equal(result.channelId, PRIVATE);
  assert.equal(client.messages.get(PRIVATE).length, 1);
  assert.equal(client.channels.length, 2);
});

test('private channel without bot access gives an actionable permission error', async () => {
  const client = createFakeDiscord();
  const original = client.request.bind(client);
  const proxy = {
    ...client,
    async request(path, options) {
      if (path === `/guilds/${GUILD}/channels`) return client.channels.filter(x => x.id !== PRIVATE);
      if (path === `/channels/${PRIVATE}`) {
        const error = new Error('Forbidden');
        error.status = 403;
        throw error;
      }
      return original(path, options);
    },
  };
  await assert.rejects(selectStorageChannel(proxy, {
    guildId: GUILD, targetId: PRIVATE, fallbackDashboardChannelId: GENERAL,
  }), /cannot access that channel.*View Channel/);
  assert.equal(client.messages.has(PRIVATE), false);
});

test('storage rejects channels belonging to another guild', async () => {
  const client = createFakeDiscord();
  const original = client.request.bind(client);
  const proxy = {
    ...client,
    async request(path, options) {
      if (path === `/guilds/${GUILD}/channels`) return client.channels.filter(x => x.id !== PRIVATE);
      if (path === `/channels/${PRIVATE}`) {
        return { ...client.channels.find(x => x.id === PRIVATE), guild_id: '999999999999999999' };
      }
      return original(path, options);
    },
  };
  await assert.rejects(selectStorageChannel(proxy, {
    guildId: GUILD, targetId: PRIVATE, fallbackDashboardChannelId: GENERAL,
  }), /different Discord server/);
});


test('new storage displays a readable embed and hides machine data in spoiler', async () => {
  const client = createFakeDiscord();
  await selectStorageChannel(client, { guildId: GUILD, targetId: PRIVATE, fallbackDashboardChannelId: GENERAL });
  const message = client.messages.get(PRIVATE)[0];
  assert.equal(message.content, '');
  assert.equal(message.embeds.length, 1);
  assert.match(message.embeds[0].title, /SpicyTracker · Private Storage/);
  assert.match(message.embeds[0].description, /\|\|CRYPTO_TRACKER_CONFIG_V1/);
  assert.match(message.embeds[0].description, /\*\*Tracked tokens\*\*  \*\*0 \/ 25\*\*/);
  const loaded = await loadStore(client, GUILD);
  assert.equal(loaded.config.dashboardChannelId, GENERAL);
  assert.equal(loaded.needsMigration, false);
});

test('legacy JSON storage remains readable and becomes formatted when saved', async () => {
  const client = createFakeDiscord();
  const legacy = { version: 1, dashboardChannelId: GENERAL, dashboardMessageId: null,
    tokens: [{ chain: 'solana', address: SOL }] };
  const id = '923456789012345678';
  client.messages.set(PRIVATE, [{ id, content: serializeConfig(legacy) }]);
  const store = await loadStore(client, GUILD);
  assert.equal(store.needsMigration, true);
  assert.equal(store.config.tokens.length, 1);
  await saveStore(client, store);
  const message = client.messages.get(PRIVATE)[0];
  assert.equal(message.content, '');
  assert.match(message.embeds[0].description, /\*\*Tracked tokens\*\*  \*\*1 \/ 25\*\*/);
  const reloaded = await loadStore(client, GUILD);
  assert.equal(reloaded.needsMigration, false);
  assert.deepEqual(reloaded.config.tokens, legacy.tokens);
});

test('storage conversion preserves previously tracked token when switching channels', async () => {
  const client = createFakeDiscord();
  const other = '623456789012345678';
  const originalConfig = { version: 1, dashboardChannelId: GENERAL, dashboardMessageId: null,
    tokens: [{ chain: 'solana', address: SOL }] };
  client.channels.push({ id: other, type: 0, name: 'crypto-tracker-data',
    topic: 'Private machine-readable watchlist for the Discord Crypto Tracker bot. Do not remove this channel.' });
  client.messages.set(other, [{ id: '723456789012345678', content: serializeConfig(originalConfig) }]);
  const result = await selectStorageChannel(client, { guildId: GUILD, targetId: PRIVATE,
    fallbackDashboardChannelId: GENERAL });
  assert.equal(result.tokens, 1);
  const message = client.messages.get(PRIVATE)[0];
  assert.equal(message.content, '');
  const storage = await loadStore(client, GUILD);
  assert.equal(storage.config.tokens.length, 1);
  assert.equal(storage.config.tokens[0].address, SOL);
});

test('formatted storage embeds preserve configuration on save and through cleanup', async () => {
  const client = createFakeDiscord();
  const config = { version: 1, dashboardChannelId: GENERAL, dashboardMessageId: null,
    tokens: [{ chain: 'solana', address: SOL }] };
  const item = createStorageEmbed(config);
  assert.ok(item.description.includes('||CRYPTO_TRACKER_CONFIG_V1'));
  assert.match(item.description, /Unknown token/);
  await selectStorageChannel(client, { guildId: GUILD, targetId: PRIVATE, fallbackDashboardChannelId: GENERAL });
  const result = await cleanupStores(client, GUILD);
  assert.equal(result.kept, PRIVATE);
  assert.deepEqual(result.removed, []);
});

test('the private configuration spoiler appears strictly after the watchlist', () => {
  const cfg = { version: 1, dashboardChannelId: GENERAL, dashboardMessageId: null,
    tokens: [{ chain: 'solana', address: SOL }] };
  const embed = createStorageEmbed(cfg);
  const description = embed.description;
  assert.equal(embed.fields, undefined);
  assert.ok(description.indexOf('**Tracked tokens**') < description.indexOf('**Watchlist**'));
  assert.ok(description.indexOf('**Watchlist**') < description.indexOf('**Internal configuration'));
  assert.ok(description.indexOf('**Internal configuration') < description.indexOf('||CRYPTO_TRACKER_CONFIG_V1'));
  assert.ok(description.length <= 4096);
});

test('old formatted storage embeds are migrated to bottom spoiler in the same message', async () => {
  const client = createFakeDiscord();
  const existingConfig = { version: 1, dashboardChannelId: GENERAL, dashboardMessageId: null,
    tokens: [{ chain: 'solana', address: SOL }] };
  const legacyEmbed = {
    description: 'This message stores your tracker settings.\\n\\n**Internal configuration (click to reveal)**\\n||' +
      serializeConfig(existingConfig) + '||',
    fields: [{ name: 'Tracked tokens', value: '**1 / 12**' }],
  };
  client.messages.set(PRIVATE, [{
    id: '923456789012345678', content: '', embeds: [legacyEmbed],
  }]);
  const store = await loadStore(client, GUILD);
  assert.equal(store.needsMigration, true);
  await saveStore(client, store);
  const updated = client.messages.get(PRIVATE)[0];
  assert.equal(updated.id, '923456789012345678');
  assert.ok(updated.embeds[0].description.indexOf('**Watchlist**') <
    updated.embeds[0].description.indexOf('**Internal configuration'));
  assert.equal((await loadStore(client, GUILD)).needsMigration, false);
  assert.deepEqual((await loadStore(client, GUILD)).config.tokens, existingConfig.tokens);
});


test('newly added token uses its DEX ticker in private storage', async function testNewSymbol(){
 const client=createFakeDiscord();
 await executeTrackerCommand({interaction:interaction("storage",[opt("target",PRIVATE)]),client,applicationId:APP});
 const reply=await executeTrackerCommand({interaction:interaction("add",[opt("chain","solana"),opt("address",SOL)]),client,applicationId:APP,fetcher:pairResponse});
 assert.match(reply,/Added/);
 const store=await loadStore(client,GUILD);
 assert.equal(store.config.tokens[0].symbol,"SOL");
 assert.match(client.messages.get(PRIVATE)[0].embeds[0].description,/\*\*SOL\*\*/);
});

test('legacy tokens gain their DEX ticker on refresh without posting extra messages', async function testOldSymbol(){
 const client=createFakeDiscord();
 await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
 const store=await loadStore(client,GUILD);
 store.config.tokens=[{chain:"solana",address:SOL}];
 await saveStore(client,store);
 await publishDashboard(client,store,{fetcher:pairResponse});
 assert.equal((await loadStore(client,GUILD)).config.tokens[0].symbol,"SOL");
 assert.match(client.messages.get(PRIVATE)[0].embeds[0].description,/\*\*SOL\*\*/);
 assert.equal(client.messages.get(GENERAL).length,1);
});


test('ATH channel command stores a selected existing text channel without creating one',async()=>{
  const client=createFakeDiscord();
  const ALERTS='623456789012345678';
  client.channels.push({id:ALERTS,type:0,name:'market-cap-alerts'});
  await executeTrackerCommand({interaction:interaction('storage',[opt('target',PRIVATE)]),client,applicationId:APP});
  const response=await executeTrackerCommand({interaction:interaction('ath-channel',[
    opt('target',ALERTS)
  ]),client,applicationId:APP});
  assert.match(response,/alerts enabled/);
  const store=await loadStore(client,GUILD);
  assert.equal(store.config.athChannelId,ALERTS);
  assert.equal(store.config.athMinPct,undefined);
  assert.match(response,/any confirmed new market-cap high/);
  assert.match(response,/1-hour/);
  assert.equal(client.log.filter(x=>x.method==='POST'&&x.path==='/guilds/'+GUILD+'/channels').length,0);
  const status=await executeTrackerCommand({interaction:interaction('ath-status'),client,applicationId:APP});
  assert.match(status,/Any confirmed market cap higher than the saved ATH/);
  assert.match(status,/Cooldown: 1 hour per token/);
  const disabled=await executeTrackerCommand({interaction:interaction('ath-off'),client,applicationId:APP});
  assert.match(disabled,/disabled/);
  assert.equal((await loadStore(client,GUILD)).config.athChannelId,null);
});
test('ATH channel command rejects private storage and invalid destinations',async()=>{
  const client=createFakeDiscord();
  await executeTrackerCommand({interaction:interaction('storage',[opt('target',PRIVATE)]),client,applicationId:APP});
  const wrong=await executeTrackerCommand({interaction:interaction('ath-channel',[opt('target',PRIVATE)]),client,applicationId:APP});
  assert.match(wrong,/different channel/);
  const unknown=await executeTrackerCommand({interaction:interaction('ath-channel',[
    opt('target','999999999999999999')
  ]),client,applicationId:APP});
  assert.match(unknown,/existing text channel/);
  assert.equal((await loadStore(client,GUILD)).config.athChannelId,undefined);
});
test('adding a token with market cap seeds observed baseline without instant alert',async()=>{
  const client=createFakeDiscord();
  await executeTrackerCommand({interaction:interaction('storage',[opt('target',PRIVATE)]),client,applicationId:APP});
  const fetcher=()=>({ok:true,json:async()=>[{
    chainId:'solana',baseToken:{address:SOL,symbol:'SOL'},
    priceUsd:'0.001',marketCap:123456,liquidity:{usd:90000}
  }]});
  const result=await executeTrackerCommand({interaction:interaction('add',[
    opt('chain','solana'),opt('address',SOL)
  ]),client,applicationId:APP,fetcher});
  assert.match(result,/Added/);
  const token=(await loadStore(client,GUILD)).config.tokens[0];
  assert.equal(token.h,123456);
  assert.equal(token.a,123456);
});


test('ATH preview posts the real-looking ATH card to selected channel without updating highs',async()=>{
  const client=createFakeDiscord();
  const ALERTS='623456789012345678';
  client.channels.push({id:ALERTS,type:0,name:'ath-alerts'});
  const live=()=>({ok:true,json:async()=>[{
    chainId:'solana',baseToken:{address:SOL,symbol:'DREAD'},
    priceUsd:'0.000034',marketCap:150000,liquidity:{usd:12000},
    url:'https://dexscreener.com/solana/dread'
  }]});
  await executeTrackerCommand({interaction:interaction('storage',[opt('target',PRIVATE)]),client,applicationId:APP});
  await executeTrackerCommand({interaction:interaction('add',[opt('chain','solana'),opt('address',SOL)]),client,applicationId:APP,fetcher:live});
  await executeTrackerCommand({interaction:interaction('ath-channel',[opt('target',ALERTS)]),client,applicationId:APP});
  const before=JSON.stringify((await loadStore(client,GUILD)).config);
  const reply=await executeTrackerCommand({interaction:interaction('ath-preview',[
    opt('token','DREAD'),opt('increase',20)
  ]),client,applicationId:APP,fetcher:live});
  assert.equal(reply.embeds?.length,1);
  assert.match(reply.embeds[0].description,/\+20\.00%/);
  const preview=client.messages.get(ALERTS);
  assert.equal(preview.length,1);
  assert.equal(preview[0].embeds[0].title,'New market-cap high');
  assert.equal(preview[0].embeds[0].color,0x22c55e);
  assert.doesNotMatch(JSON.stringify(preview[0].embeds[0]),/PREVIEW|TEST ONLY|Simulated|No changes saved/i);
  assert.match(preview[0].embeds[0].description,/\+20\.00%/);
  assert.deepEqual(preview[0].allowed_mentions.parse,[]);
  assert.equal(JSON.stringify((await loadStore(client,GUILD)).config),before);
  assert.equal(client.messages.get(GENERAL).length,1);
});

test('ATH preview allows a 1000% simulated gain, blocks over 1000%, and never updates the stored ATH',async()=>{
  const client=createFakeDiscord();
  const live=()=>({ok:true,json:async()=>[{
    chainId:'solana',baseToken:{address:SOL,symbol:'DREAD'},
    pairAddress:'preview-test-pool',priceUsd:'0.0001',marketCap:200000,
    liquidity:{usd:12000},url:'https://dexscreener.com/solana/preview-test-pool',
  }]});
  await executeTrackerCommand({
    interaction:interaction('storage',[opt('target',PRIVATE)]),client,applicationId:APP,
  });
  await executeTrackerCommand({
    interaction:interaction('add',[opt('chain','solana'),opt('address',SOL)]),
    client,applicationId:APP,fetcher:live,
  });
  const original=JSON.stringify((await loadStore(client,GUILD)).config);
  const beforeMessages=client.messages.get(GENERAL).length;
  const accepted=await executeTrackerCommand({
    interaction:interaction('ath-preview',[opt('token',SOL),opt('increase',1000)]),
    client,applicationId:APP,fetcher:live,
  });
  assert.equal(accepted.embeds?.length,1);
  assert.match(accepted.embeds[0].description,/\+1000\.00%/);
  assert.match(accepted.embeds[0].description,/\$2\.20M/);
  assert.equal(client.messages.get(GENERAL).length,beforeMessages+1);
  assert.equal(JSON.stringify((await loadStore(client,GUILD)).config),original);

  const blocked=await executeTrackerCommand({
    interaction:interaction('ath-preview',[opt('token',SOL),opt('increase',1001)]),
    client,applicationId:APP,fetcher:live,
  });
  assert.match(blocked,/between 1% and 1000%/);
  assert.equal(client.messages.get(GENERAL).length,beforeMessages+1);
  assert.equal(JSON.stringify((await loadStore(client,GUILD)).config),original);
});

test('ATH preview works without alert setup in command channel and supports contract selection',async()=>{
  const client=createFakeDiscord();
  const live=()=>({ok:true,json:async()=>[{
    chainId:'solana',baseToken:{address:SOL,symbol:'DREAD'},priceUsd:'0.01',
    marketCap:50000,liquidity:{usd:12000}
  }]});
  await executeTrackerCommand({interaction:interaction('storage',[opt('target',PRIVATE)]),client,applicationId:APP});
  await executeTrackerCommand({interaction:interaction('add',[opt('chain','solana'),opt('address',SOL)]),client,applicationId:APP,fetcher:live});
  const before=client.messages.get(GENERAL).length;
  const reply=await executeTrackerCommand({interaction:interaction('ath-preview',[
    opt('token',SOL)
  ]),client,applicationId:APP,fetcher:live});
  assert.equal(reply.embeds?.length,1);
  assert.equal(client.messages.get(GENERAL).length,before+1);
  assert.equal(client.messages.get(GENERAL)[0].embeds[0].footer.text,'Highest observed since tracking began · Not verified lifetime ATH · DEX Screener');
  assert.equal((await loadStore(client,GUILD)).config.athChannelId,undefined);
});

test('ATH preview rejects unknown contracts and private storage as a target',async()=>{
  const client=createFakeDiscord();
  const live=()=>({ok:true,json:async()=>[{
    chainId:'solana',baseToken:{address:SOL,symbol:'DREAD'},priceUsd:'0.01',marketCap:50000
  }]});
  await executeTrackerCommand({interaction:interaction('storage',[opt('target',PRIVATE)]),client,applicationId:APP});
  await executeTrackerCommand({interaction:interaction('add',[opt('chain','solana'),opt('address',SOL)]),client,applicationId:APP,fetcher:live});
  const unknown=await executeTrackerCommand({interaction:interaction('ath-preview',[opt('token','FAKE')]),client,applicationId:APP,fetcher:live});
  assert.match(unknown,/No matching tracked token/);
  const privateChannel=await executeTrackerCommand({interaction:interaction('ath-preview',[opt('target',PRIVATE)]),client,applicationId:APP,fetcher:live});
  assert.match(privateChannel,/private storage channel/);
  assert.equal(client.messages.get(GENERAL).length,1);
});


test('authenticated refresh registers the ATH preview slash command once and remembers schema revision',async()=>{
  const client=createFakeDiscord();
  await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
  let puts=0;
  const original=client.request.bind(client);
  client.request=async(path,opts={})=>{
    if(path==='/applications/'+APP+'/guilds/'+GUILD+'/commands' && opts.method==='PUT'){
      puts++;
      const command=opts.body[0];
      assert.equal(command.name,'tracker');
      const preview = command.options.find(x=>x.name==='ath-preview');
      assert.ok(preview);
      const increaseOption = preview.options.find(x=>x.name==='increase');
      assert.equal(increaseOption.min_value,1);
      assert.equal(increaseOption.max_value,1000);
      assert.ok(command.options.some(x=>x.name==='selloff-channel'));
      assert.ok(command.options.some(x=>x.name==='selloff-preview'));
      assert.ok(command.options.some(x=>x.name==='alert-diagnostics'));
      assert.ok(command.options.some(x=>x.name==='ath-rebaseline'));
      const athChannel=command.options.find(x=>x.name==='ath-channel');
      assert.ok(athChannel);
      assert.deepEqual(athChannel.options.map(o=>o.name),['target']);
      assert.ok(command.options.length<=25);
      return [{name:'tracker'}];
    }
    return original(path,opts);
  };
  const store=await loadStore(client,GUILD);
  assert.equal(await syncTrackerCommandsIfNeeded(client,store,APP,GUILD),true);
  assert.equal(puts,1);
  assert.equal((await loadStore(client,GUILD)).config.cv,11);
  assert.equal(await syncTrackerCommandsIfNeeded(client,store,APP,GUILD),false);
  assert.equal(puts,1);
});

test('command sync skips missing Discord application ID and does not alter storage',async()=>{
  const client=createFakeDiscord();
  await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
  const store=await loadStore(client,GUILD);
  const before=JSON.stringify(store.config);
  assert.equal(await syncTrackerCommandsIfNeeded(client,store,null,GUILD),false);
  assert.equal(JSON.stringify(store.config),before);
  assert.equal(client.log.filter(x=>x.method==='PUT').length,0);
});

test('historical ATH command saves reference independently of observed highs',async()=>{
  const client=createFakeDiscord();
  const live=()=>({ok:true,json:async()=>[{
    chainId:'solana',baseToken:{address:SOL,symbol:'DREAD'},
    priceUsd:'0.000035',marketCap:31000,liquidity:{usd:11970}
  }]});
  await executeTrackerCommand({interaction:interaction('storage',[opt('target',PRIVATE)]),client,applicationId:APP});
  await executeTrackerCommand({interaction:interaction('add',[opt('chain','solana'),opt('address',SOL)]),
    client,applicationId:APP,fetcher:live});
  const reply=await executeTrackerCommand({interaction:interaction('ath-set',[
    opt('token','DREAD'),opt('market-cap',48700)
  ]),client,applicationId:APP});
  assert.match(reply,/\$48,700/);
  const saved=(await loadStore(client,GUILD)).config.tokens[0];
  assert.equal(saved.h,31000);
  assert.equal(saved.b,48700);
  const status=await executeTrackerCommand({interaction:interaction('ath-status'),client,applicationId:APP});
  assert.match(status,/entered ATH \$48,700/);
});


test('rug-channel, status, preview and off keep warnings in the chosen channel', async () => {
  const client=createFakeDiscord();
  const rug='623456789012345678';
  client.channels.push({id:rug,name:'rug-alerts',type:0});
  await selectStorageChannel(client, {guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
  const stored=await loadStore(client,GUILD);
  stored.config.tokens=[{chain:'solana',address:SOL,symbol:'DREAD'}];
  await saveStore(client,stored);
  const enabled=await executeTrackerCommand({
    interaction:interaction('rug-channel',[opt('target',rug)]),client,applicationId:APP,
  });
  assert.match(enabled,/Rug watch enabled/);
  assert.equal((await loadStore(client,GUILD)).config.rugChannelId,rug);
  const status=await executeTrackerCommand({
    interaction:interaction('rug-status'),client,applicationId:APP,
  });
  assert.match(status,/Suspected rug watch/);
  assert.match(status,/95%/);
  const preview=await executeTrackerCommand({
    interaction:interaction('rug-preview'),client,applicationId:APP,fetcher:pairResponse,
  });
  // The actual card is IDENTICAL to the posted preview embed and uses the
  // same production title/footer. Only ordinary message text labels simulation.
  assert.equal(preview.embeds[0].title,'⚠️ Suspected rug · Liquidity collapse');
  assert.equal(client.messages.get(rug).length,1);
  const posted=client.messages.get(rug)[0];
  assert.deepEqual(preview.embeds[0],posted.embeds[0]);
  assert.equal(preview.content,posted.content);
  assert.match(posted.content,/Preview only.*simulated/);
  assert.equal(posted.embeds[0].footer.text,
    'Suspicious market activity only · Not proof of fraud · DEX Screener sampled data');
  assert.doesNotMatch(JSON.stringify(posted.embeds[0]),/TEST|Simulation only|Preview only/);
  const disabled=await executeTrackerCommand({
    interaction:interaction('rug-off'),client,applicationId:APP,
  });
  assert.match(disabled,/disabled/);
  assert.equal((await loadStore(client,GUILD)).config.rugChannelId,null);
});


test('selloff channel can be selected independently of Rug Watch or ATH, including shared channel',async()=>{
  const client=createFakeDiscord();
  const selloff='623456789012345678';
  const rug='723456789012345678';
  client.channels.push({id:selloff,name:'selling-alerts',type:0});
  client.channels.push({id:rug,name:'liquidity-alerts',type:0});
  await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
  const rugEnabled=await executeTrackerCommand({
    interaction:interaction('rug-channel',[opt('target',rug)]),client,applicationId:APP,
  });
  assert.match(rugEnabled,/Rug watch enabled/);
  const enabled=await executeTrackerCommand({
    interaction:interaction('selloff-channel',[opt('target',selloff)]),client,applicationId:APP,
  });
  assert.match(enabled,/Large Selloff alerts enabled/);
  let cfg=(await loadStore(client,GUILD)).config;
  assert.equal(cfg.rugChannelId,rug);
  assert.equal(cfg.selloffChannelId,selloff);
  const status=await executeTrackerCommand({interaction:interaction('selloff-status'),client,applicationId:APP});
  assert.match(status,/Channel: <#623456789012345678>/);
  assert.match(status,/60 minutes/);
  const same=await executeTrackerCommand({
    interaction:interaction('selloff-channel',[opt('target',rug)]),client,applicationId:APP,
  });
  assert.match(same,/Large Selloff alerts enabled/);
  cfg=(await loadStore(client,GUILD)).config;
  assert.equal(cfg.selloffChannelId,rug);
  assert.equal(cfg.rugChannelId,rug);
  const off=await executeTrackerCommand({interaction:interaction('selloff-off'),client,applicationId:APP});
  assert.match(off,/disabled/);
  cfg=(await loadStore(client,GUILD)).config;
  assert.equal(cfg.selloffChannelId,null);
  assert.equal(cfg.rugChannelId,rug);
});
test('selloff channel refuses private storage, invalid IDs, or non-text channel',async()=>{
  const client=createFakeDiscord();
  await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
  const invalid=await executeTrackerCommand({interaction:interaction('selloff-channel',[opt('target','banana')]),client,applicationId:APP});
  assert.match(invalid,/valid text channel/);
  const privateResult=await executeTrackerCommand({interaction:interaction('selloff-channel',[opt('target',PRIVATE)]),client,applicationId:APP});
  assert.match(privateResult,/private storage/);
  const unknown=await executeTrackerCommand({interaction:interaction('selloff-channel',[opt('target','823456789012345678')]),client,applicationId:APP});
  assert.match(unknown,/existing text channel/);
  assert.equal((await loadStore(client,GUILD)).config.selloffChannelId,undefined);
});
test('selloff preview uses the exact real warning embed and does not change cooldown',async()=>{
  const client=createFakeDiscord();
  const selloff='623456789012345678';
  client.channels.push({id:selloff,name:'selloff-alerts',type:0});
  await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
  const store=await loadStore(client,GUILD);
  store.config.selloffChannelId=selloff;
  store.config.tokens=[{chain:'solana',address:SOL,symbol:'DREAD',s:1790000000}];
  await saveStore(client,store);
  const before=JSON.stringify((await loadStore(client,GUILD)).config);
  const result=await executeTrackerCommand({
    interaction:interaction('selloff-preview'),client,applicationId:APP,fetcher:pairResponse,
  });
  assert.equal(result.embeds[0].title,'🟥 Large Selloff Detected');
  assert.match(result.content,/Preview only/);
  const posted=client.messages.get(selloff)[0];
  assert.deepEqual(posted.embeds[0],result.embeds[0]);
  assert.equal(posted.content,result.content);
  assert.doesNotMatch(JSON.stringify(posted.embeds),/Preview only|Simulation only|TEST/);
  assert.deepEqual(posted.allowed_mentions.parse,[]);
  assert.match(posted.embeds[0].description,/Price change \(within 5 minutes\): \*\*-25\.00%\*\*/);
  assert.equal(JSON.stringify((await loadStore(client,GUILD)).config),before);
  const privateResult=await executeTrackerCommand({
    interaction:interaction('selloff-preview',[opt('target',PRIVATE)]),
    client,applicationId:APP,fetcher:pairResponse,
  });
  assert.match(privateResult,/private storage/);
});


test('per-token alert diagnostics reports pool and check status without changing saved state',async()=>{
 const client=createFakeDiscord();
 await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
 const store=await loadStore(client,GUILD);
 store.config.tokens=[{chain:'solana',address:SOL,symbol:'GOO',
   p:'pool-key-123',d:[1795824000,0,0],h:35000,a:35000}];
 await saveStore(client,store);
 const before=JSON.stringify((await loadStore(client,GUILD)).config);
 const response=await executeTrackerCommand({
   interaction:interaction('alert-diagnostics',[opt('token',SOL)]),
   client,applicationId:APP,fetcher:pairResponse,
 });
 assert.match(response,/Alert Diagnostics/);
 assert.match(response,/Last scheduled check/);
 assert.match(response,/Selected pool/);
 assert.match(response,/Selloff/);
 assert.match(response,/Rug\/Liquidity/);
 assert.match(response,/ATH/);
 assert.equal(JSON.stringify((await loadStore(client,GUILD)).config),before);
 const unknown=await executeTrackerCommand({
   interaction:interaction('alert-diagnostics',[opt('token','UNKNOWN')]),
   client,applicationId:APP,fetcher:pairResponse,
 });
 assert.match(unknown,/No matching tracked token/);
});


test('ATH rebaseline repairs a false recorded high without touching Rug or Selloff channels',async()=>{
 const client=createFakeDiscord();
 await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
 const store=await loadStore(client,GUILD);
 const originalRug='623456789012345678', originalSelloff='723456789012345678';
 store.config.rugChannelId=originalRug;
 store.config.selloffChannelId=originalSelloff;
 store.config.tokens=[{chain:'solana',address:SOL,symbol:'STOW',
   h:242870,a:242870,t:1796216400,b:130000,s:1796216200,
   p:'wrong-pool',r:['wrong-pool',12000,0.000243,1796216400,0]}];
 await saveStore(client,store);
 const fetcher=async()=>({ok:true,json:async()=>[
   {chainId:'solana',pairAddress:'most-liquid',baseToken:{address:SOL,symbol:'STOW'},
    priceUsd:'0.00013',marketCap:128000,liquidity:{usd:18000}},
   {chainId:'solana',pairAddress:'wrong-pool',baseToken:{address:SOL,symbol:'STOW'},
    priceUsd:'0.000243',marketCap:242870,liquidity:{usd:100}},
 ]});
 const result=await executeTrackerCommand({
   interaction:interaction('ath-rebaseline',[
     opt('token',SOL),opt('market-cap',128000)
   ]),
   client,applicationId:APP,fetcher,
 });
 assert.match(result,/Rebaselined observed ATH/);
 assert.match(result,/\$128,000/);
 assert.match(result,/historical ATH reference is unchanged/);
 assert.match(result,/ATH confirmation can start immediately/);
 const current=(await loadStore(client,GUILD)).config;
 assert.equal(current.tokens[0].h,128000);
 assert.equal(current.tokens[0].a,128000);
 assert.equal(current.tokens[0].t,0);
 assert.equal(current.tokens[0].p,'most-liquid');
 assert.equal(current.tokens[0].q,undefined);
 assert.ok(current.tokens[0].z>0);
 assert.equal(current.tokens[0].b,130000);
 assert.equal(current.tokens[0].s,1796216200);
 assert.deepEqual(current.tokens[0].r,['wrong-pool',12000,0.000243,1796216400,0]);
 assert.equal(current.rugChannelId,originalRug);
 assert.equal(current.selloffChannelId,originalSelloff);
});

test('STOW: correcting a false $315,342 observed ATH permits a verified $300,000 alert after three readings',async()=>{
 const client=createFakeDiscord();
 const ATH='623456789012345678', RUG='723456789012345678', SELL='823456789012345678';
 await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
 const store=await loadStore(client,GUILD);
 store.config.athChannelId=ATH;
 store.config.rugChannelId=RUG;
 store.config.selloffChannelId=SELL;
 store.config.tokens=[{chain:'solana',address:SOL,symbol:'STOW',
   h:315342,a:315342,b:185000,
   t:Math.floor(Date.now()/1000)-300,s:1796216200,
   p:'old-pool',r:['old-pool',12000,0.000315,1796216400,0]}];
 await saveStore(client,store);
 const fixed=await executeTrackerCommand({
   interaction:interaction('ath-rebaseline',[
     opt('token',SOL),opt('market-cap',185000)
   ]),
   client,applicationId:APP,fetcher:async()=>({ok:true,json:async()=>[
     {chainId:'solana',pairAddress:'active-main-pool',baseToken:{address:SOL,symbol:'STOW'},
       priceUsd:'0.00030',marketCap:300000,liquidity:{usd:35000}}
   ]}),
 });
 assert.match(fixed,/Rebaselined observed ATH/);
 assert.match(fixed,/ATH confirmation can start immediately/);
 const loaded=await loadStore(client,GUILD);
 const token=loaded.config.tokens[0];
 assert.equal(token.h,185000);
 assert.equal(token.a,185000);
 assert.equal(token.t,0,'a manual correction must not impose an artificial hour-long cooldown');
 assert.equal(token.b,185000);
 const start=Date.now();
 const pair={chainId:'solana',pairAddress:'active-main-pool',
   baseToken:{address:SOL,symbol:'STOW'},priceUsd:'0.00030',
   marketCap:300000,liquidity:{usd:35000}};
 for(const i of [0,1]){
   const result=await updateObservedHighs(client,loaded,[{token,pair}],
     {now:()=>new Date(start + i*60_000)});
   assert.equal(result.alerts,0);
   assert.equal(token.h,185000,'unconfirmed high must never overwrite saved reference');
 }
 const announced=await updateObservedHighs(client,loaded,[{token,pair}],
   {now:()=>new Date(start + 120_000)});
 assert.equal(announced.alerts,1);
 assert.equal(token.h,300000);
 assert.equal(token.a,300000);
 assert.ok(token.t>0,'real posted alert starts the one-hour notification cooldown');
 const posts=client.messages.get(ATH)||[];
 assert.equal(posts.length,1);
 assert.match(posts[0].embeds[0].description,/\$300\.00K/);
 assert.match(posts[0].embeds[0].description,/\$185\.00K/);
 const saved=(await loadStore(client,GUILD)).config;
 assert.equal(saved.tokens[0].h,300000);
 assert.equal(saved.tokens[0].b,185000);
 assert.equal(saved.rugChannelId,RUG);
 assert.equal(saved.selloffChannelId,SELL);
 assert.equal(saved.tokens[0].s,1796216200);
});

test('ATH rebaseline requires a valid live or manually checked market cap',async()=>{
 const client=createFakeDiscord();
 await selectStorageChannel(client,{guildId:GUILD,targetId:PRIVATE,fallbackDashboardChannelId:GENERAL});
 const store=await loadStore(client,GUILD);
 store.config.tokens=[{chain:'solana',address:SOL,symbol:'STOW',h:242870,a:242870}];
 await saveStore(client,store);
 const unavailable=async()=>({ok:true,json:async()=>[]});
 const result=await executeTrackerCommand({
   interaction:interaction('ath-rebaseline',[opt('token',SOL)]),
   client,applicationId:APP,fetcher:unavailable,
 });
 assert.match(result,/market-cap/);
 assert.equal((await loadStore(client,GUILD)).config.tokens[0].h,242870);
});
