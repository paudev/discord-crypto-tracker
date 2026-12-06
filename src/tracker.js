import { CONFIG_MARKER, MAX_TOKENS, safeText } from './discord.js';
import { fetchAllPairs, poolKey } from './dexscreener.js';
import { deflateRawSync, inflateRawSync, brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';

const CONFIG_CHANNEL_NAME = 'crypto-tracker-data';
const VIEW_CHANNEL = 1024n;
const SEND_MESSAGES = 2048n;
const READ_HISTORY = 65536n;
const MANAGE_CHANNELS = 16n;
const EMBED_COLOR = 0x5865f2;
const SELL_SAMPLES_MARKER = '||SELL_SAMPLES_V1\n';
const MARKET_SAMPLES_MARKER = '||MARKET_SAMPLES_V2\n';
const MARKET_SAMPLE_BYTES = 56;

export function parseConfig(input) {
  const sources = typeof input === 'string' ? [{ text: input, fields: [] }] : [
    { text: input?.content, fields: [] },
    ...(Array.isArray(input?.embeds) ? input.embeds.map(embed =>
      ({ text: embed?.description, fields: embed?.fields || [] })) : []),
  ];
  for (const source of sources) {
    const text = String(source.text ?? '');
    let raw = text.startsWith(CONFIG_MARKER) ? text : null;
    if (!raw) {
      const start = text.indexOf('||' + CONFIG_MARKER);
      if (start >= 0) {
        const end = text.indexOf('||', start + 2);
        if (end >= 0) raw = text.slice(start + 2, end);
      }
    }
    if (!raw) continue;
    try {
      // Large 25-token watchlists append compressed-data chunks in embed fields.
      if ((raw.startsWith(CONFIG_MARKER + 'z:') || raw.startsWith(CONFIG_MARKER + 'b:')) && Array.isArray(source.fields)) {
        const rest = source.fields.filter(f => String(f.name).startsWith('Config continuation '));
        for (const field of rest) {
          const value = String(field.value ?? '');
          if (!value.startsWith('||') || !value.endsWith('||')) throw new Error('Invalid config continuation');
          raw += value.slice(2, -2);
        }
      }
      const encoded = raw.slice(CONFIG_MARKER.length);
      const data = JSON.parse(encoded.startsWith('b:')
        ? brotliDecompressSync(Buffer.from(encoded.slice(2), 'base64'),
          { maxOutputLength: 100_000 }).toString('utf8')
        : encoded.startsWith('z:')
          ? inflateRawSync(Buffer.from(encoded.slice(2), 'base64'),
            { maxOutputLength: 100_000 }).toString('utf8')
          : encoded);
      if (encoded.startsWith('b:')) {
        // Rebuild fields that were deliberately deduplicated in compact
        // storage. Old raw/z: records remain byte-for-byte compatible.
        for (const token of data.tokens || []) {
          const mask = Number(token._c) || 0;
          if (mask & 1) token.p = token.r?.[0];
          if ((mask & 2) && Array.isArray(token.q)) token.q[1] = token.r?.[0];
          delete token._c;
        }
      }
      if (data.version !== 1 || !Array.isArray(data.tokens) || data.tokens.length > MAX_TOKENS) continue;
      if (!/^\d{16,22}$/.test(data.dashboardChannelId)) continue;
      if (data.dashboardMessageId && !/^\d{16,22}$/.test(data.dashboardMessageId)) continue;
      if (data.dashboardMessageIds != null &&
          (!Array.isArray(data.dashboardMessageIds) || data.dashboardMessageIds.length > 5 ||
           !data.dashboardMessageIds.every(id => /^\d{16,22}$/.test(String(id))))) continue;
      if (data.athChannelId != null && !/^\d{16,22}$/.test(data.athChannelId)) continue;
      if (data.rugChannelId != null && !/^\d{16,22}$/.test(data.rugChannelId)) continue;
      if (data.selloffChannelId != null && !/^\d{16,22}$/.test(data.selloffChannelId)) continue;
      if (data.athMinPct != null && (!Number.isFinite(data.athMinPct) || data.athMinPct < 0 || data.athMinPct > 100)) continue;
      // The same storage message holds the compact sampled-price history.
      const sidecar=typeof input==='object'?String(input?.content||''):'';
      if(sidecar.startsWith(SELL_SAMPLES_MARKER)&&sidecar.endsWith('||')){
        try{
          const rows=JSON.parse(brotliDecompressSync(Buffer.from(
            sidecar.slice(SELL_SAMPLES_MARKER.length,-2),'base64'),{maxOutputLength:20000}).toString('utf8'));
          if(Array.isArray(rows)&&rows.length===data.tokens.length)
            rows.forEach((row,i)=>{if(Array.isArray(row)&&row.length===9){
              if(row[1]===null)row[1]=data.tokens[i].p;
              if(typeof row[1]==='string'&&row[1])data.tokens[i].v=row;
            }});
        }catch{/* Invalid history is discarded; never fabricate a decline. */}
      }
      if(sidecar.startsWith(MARKET_SAMPLES_MARKER)&&sidecar.endsWith('||')){
        try{
          decodeMarketSamples(data,Buffer.from(sidecar.slice(MARKET_SAMPLES_MARKER.length,-2),'base64'));
        }catch{/* Invalid history is discarded; alert rules rebuild from fresh samples. */}
      }
      return data;
    } catch {
      continue;
    }
  }
  return null;
}

export function serializeConfig(config) {
  const json = JSON.stringify(config);
  const raw = CONFIG_MARKER + json;
  // Keep raw and existing z: records compatible. Only dense watchlists need
  // stronger compression, avoiding a second message or paid external storage.
  let body = config.tokens?.length > 12 || raw.length > 3000
    ? CONFIG_MARKER + 'z:' + deflateRawSync(Buffer.from(json)).toString('base64')
    : raw;
  if (body.length > 5000) {
    const compact = { ...config, tokens: config.tokens.map(token => {
      const item = { ...token };
      let mask = 0;
      if (item.r?.[0] && item.p === item.r[0]) { delete item.p; mask |= 1; }
      if (item.r?.[0] && item.q?.[1] === item.r[0]) {
        // Only deduplicate the pool key. Preserve the remaining verification
        // fields (first cap, consecutive check count, most recent timestamp).
        item.q = [item.q[0], 0, ...item.q.slice(2)]; mask |= 2;
      }
      if (mask) item._c = mask;
      return item;
    }) };
    const compressed = brotliCompressSync(Buffer.from(JSON.stringify(compact)), {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    });
    body = CONFIG_MARKER + 'b:' + compressed.toString('base64');
  }
  if (body.length > 5500) throw new Error('Watchlist exceeds available private storage space.');
  return body;
}

const STORE_TOPIC = 'Private machine-readable watchlist for the Discord Crypto Tracker bot. Do not remove this channel.';
const STORAGE_MARKER = '[SpicyTracker storage]';

export function createStorageEmbed(config, maxPreview = null) {
  const tokens = Array.isArray(config.tokens) ? config.tokens : [];
  // For large watchlists keep the private preview short to reserve space for
  // full, lossless compressed configuration and recorded ATH/rug/selloff history.
  // Reduce only the visible private preview if storage approaches Discord's cap.
  const previewCount = maxPreview == null ? (tokens.length > 12 ? 5 : 12) : maxPreview;
  const visible = tokens.slice(0, previewCount);
  const listing = tokens.length
    ? visible.map((token, i) => {
        const address = String(token.address ?? '');
        const short = address.length > 22 ? address.slice(0, 8) + '…' + address.slice(-6) : address;
        return (i + 1) + '. **' + (safeText(token.symbol || token.name, 24) || 'Unknown token') +
          '** · ' + String.fromCharCode(96) + short + String.fromCharCode(96);
      }).join('\n') + (tokens.length > visible.length
        ? '\n*+' + (tokens.length - visible.length) + ' more · Use /tracker list*' : '')
    : '*No tokens are currently saved in this watchlist.*';
  const title = '🔒 SpicyTracker · Private Storage';
  const footer = { text: 'Managed by SpicyTracker · Do not delete or edit this message' };
  const heading = [
    'This message stores your tracker settings. You can move this channel or restrict who can see it.',
    '',
    '**Tracked tokens**  **' + tokens.length + ' / ' + MAX_TOKENS + '**   ·   **Price dashboard**  <#' +
      config.dashboardChannelId + '>',
    '**Observed-high alerts**  ' + (config.athChannelId ? '<#' + config.athChannelId + '>' : 'Off'),
    '**Rug watch**  ' + (config.rugChannelId ? '<#' + config.rugChannelId + '>' : 'Off'),
    '**Large selloff alerts**  ' + (config.selloffChannelId ? '<#' + config.selloffChannelId + '>' : 'Off'),
    '',
    '**Watchlist**',
    listing,
    '',
    '**Internal configuration (click to reveal)**',
    '',
  ].join('\n');
  const configText = serializeConfig(config);
  const firstSize = Math.max(0, 4096 - heading.length - 4);
  const first = configText.slice(0, firstSize);
  const remaining = configText.slice(firstSize);
  const fields = [];
  for (let i = 0; i < remaining.length; i += 1000) {
    fields.push({ name: 'Config continuation ' + (fields.length + 1),
      value: '||' + remaining.slice(i, i + 1000) + '||', inline: false });
  }
  const description = heading + '||' + first + '||';
  const totalChars = title.length + description.length + footer.text.length +
    fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  if (totalChars > 6000 && visible.length) return createStorageEmbed(config, 0);
  if (totalChars > 6000) throw new Error('Watchlist configuration exceeds Discord storage limits.');
  return { title, color: 0x5865f2, description, ...(fields.length ? { fields } : {}), footer };
}


function isFormattedStorageMessage(message) {
  return Array.isArray(message?.embeds) && message.embeds.some(embed => {
    const description = embed?.description;
    if (typeof description !== "string") return false;
    const watchlist = description.indexOf("**Watchlist**");
    const internalConfig = description.indexOf("**Internal configuration (click to reveal)**");
    // Detect the new bottom-aligned spoiler; old embeds with the spoiler
    // above the fields are migrated in place on the next /tracker list.
    return watchlist >= 0 && internalConfig > watchlist
      && description.includes("||" + CONFIG_MARKER);
  });
}

function hasConfigMarker(message) {
  return String(message?.content ?? "").startsWith(CONFIG_MARKER)
    || (Array.isArray(message?.embeds) && message.embeds.some(embed =>
      String(embed?.description ?? "").includes(CONFIG_MARKER)
    ));
}

async function inspectStores(client, guildId) {
  const channels = await client.request(`/guilds/${guildId}/channels`);
  if (!Array.isArray(channels)) throw new Error('Discord did not return server channels');
  const stores = [];
  for (const channel of channels.filter(c => c.type === 0 && (c.name === CONFIG_CHANNEL_NAME || String(c.topic || '').includes(STORAGE_MARKER)))) {
    try {
      const messages = await client.request(`/channels/${channel.id}/messages?limit=100`);
      if (!Array.isArray(messages)) throw new Error('Discord returned invalid configuration messages');
      const configs = messages.flatMap(message => {
        const config = parseConfig(message);
        return config ? [{ messageId: message.id, config, needsMigration: !isFormattedStorageMessage(message) }] : [];
      });
      const invalidConfig = messages.some(m => hasConfigMarker(m) && !parseConfig(m));
      stores.push({ channel, messages, configs, invalidConfig });
    } catch (readError) {
      stores.push({ channel, readError, configs: [], invalidConfig: false, messages: [] });
    }
  }
  return stores;
}

function preferredStore(inspections) {
  const choices = inspections.flatMap(item => item.configs.map(entry => ({
    configChannelId: item.channel.id,
    configMessageId: entry.messageId,
    config: entry.config,
    needsMigration: entry.needsMigration,
  })));
  const topics = new Map(inspections.map(x => [x.channel.id, String(x.channel.topic || '')]));
  choices.sort((a, b) =>
    Number(topics.get(b.configChannelId)?.includes(STORAGE_MARKER)) - Number(topics.get(a.configChannelId)?.includes(STORAGE_MARKER))
    || (BigInt(b.configMessageId) > BigInt(a.configMessageId) ? 1 : BigInt(b.configMessageId) < BigInt(a.configMessageId) ? -1 : 0)
    || b.config.tokens.length - a.config.tokens.length);
  return choices[0] || null;
}

export async function loadStore(client, guildId) {
  return preferredStore(await inspectStores(client, guildId));
}

export async function createStore(client, { guildId }) {
  // Storage channel creation is user-controlled. Never create a duplicate channel.
  const existing = await loadStore(client, guildId);
  if (existing) return existing;
  throw new Error('Choose a private storage channel with /tracker storage before adding tokens.');
}

export async function ensureStore(client, params) {
  return await loadStore(client, params.guildId) || await createStore(client, params);
}

// Store sampled prices in the otherwise unused content of the existing
// private message. One Discord write, no extra market calls or messages.
// Fixed-size sidecar: 56 bytes/token, at most 1,868 base64 characters
// for 25 tokens. Pool identities are already in the configuration (p/r).
// Prices and liquidity are float32; timestamps and offsets are integer.
function encodeMarketSamples(tokens) {
  const buf=Buffer.alloc(tokens.length*MARKET_SAMPLE_BYTES);
  for(let i=0;i<tokens.length;i++){
    const token=tokens[i],v=token.v,w=token.w,o=i*MARKET_SAMPLE_BYTES;
    if(Array.isArray(v)&&v[1]===token.p&&Number.isSafeInteger(Number(v[0]))&&Number(v[0])>0&&Number(v[0])<=0xffffffff&&Number(v[2])>0){
      buf.writeUInt32LE(Number(v[0]),o);
      buf.writeFloatLE(Number(v[2]),o+4);
      for(let j=0;j<6;j++){
        const at=Number(v[3+j*2]),price=Number(v[4+j*2]),delta=Number(v[0])-at;
        const valid=at>0&&Number.isInteger(delta)&&delta>=0&&delta<65535&&Number.isFinite(price)&&price>0;
        buf.writeUInt16LE(valid?delta:65535,o+8+j*6);
        buf.writeFloatLE(valid?price:0,o+10+j*6);
      }
    }
    if(Array.isArray(w)&&token.r?.[0]&&Number.isSafeInteger(Number(w[0]))&&Number(w[0])>0&&Number(w[0])<=0xffffffff&&Number(w[1])>=0&&Number(w[2])>0){
      buf.writeUInt32LE(Number(w[0]),o+44);
      buf.writeFloatLE(Number(w[1]),o+48);
      buf.writeFloatLE(Number(w[2]),o+52);
    }
  }
  return buf;
}
function decodeMarketSamples(data,buf) {
  if(buf.length!==data.tokens.length*MARKET_SAMPLE_BYTES)return;
  for(let i=0;i<data.tokens.length;i++){
    const token=data.tokens[i],o=i*MARKET_SAMPLE_BYTES,ts=buf.readUInt32LE(o),price=buf.readFloatLE(o+4);
    if(ts&&token.p&&Number.isFinite(price)&&price>0){
      const v=[ts,token.p,price];
      for(let j=0;j<6;j++){
        const delta=buf.readUInt16LE(o+8+j*6),p=buf.readFloatLE(o+10+j*6);
        v.push(delta!==65535&&Number.isFinite(p)&&p>0?ts-delta:0,
          delta!==65535&&Number.isFinite(p)&&p>0?p:0);
      }
      token.v=v;
    }
    const at=buf.readUInt32LE(o+44),liq=buf.readFloatLE(o+48),p=buf.readFloatLE(o+52);
    if(at&&token.r?.[0]&&Number.isFinite(liq)&&liq>=0&&Number.isFinite(p)&&p>0)token.w=[at,liq,p];
  }
}

export function createStoragePayload(config) {
  if(config.tokens.some(token=>Array.isArray(token.w)||(Array.isArray(token.v)&&token.v.length>9))){
    const tokens=config.tokens.map(token=>{
      const {v,w,...rest}=token;
      if(v&&!rest.p)rest.p=v[1];
      return rest;
    });
    const encoded=encodeMarketSamples(config.tokens.map((token,i)=>({...token,p:tokens[i].p})));
    const content=MARKET_SAMPLES_MARKER+encoded.toString('base64')+'||';
    if(content.length>2000)throw new Error('Market samples exceed Discord storage limits.');
    return {content,embeds:[createStorageEmbed({...config,tokens})],allowed_mentions:{parse:[]}};
  }
  const rows=config.tokens.map(token=>Array.isArray(token.v)?
    [token.v[0],token.v[1]===token.p?null:token.v[1],...token.v.slice(2)]:null);
  const hasSamples=rows.some(Boolean);
  const main=hasSamples?{...config,tokens:config.tokens.map(({v,...token})=>token)}:config;
  const content=hasSamples?SELL_SAMPLES_MARKER+brotliCompressSync(Buffer.from(JSON.stringify(rows)),
    {params:{[zlibConstants.BROTLI_PARAM_QUALITY]:9}}).toString('base64')+'||':'';
  if(content.length>2000)throw new Error('Selloff sample data exceeds Discord storage limits.');
  return {content,embeds:[createStorageEmbed(main)],allowed_mentions:{parse:[]}};
}

export async function saveStore(client, store) {
  await client.request(`/channels/${store.configChannelId}/messages/${store.configMessageId}`, {
    method: 'PATCH', body: createStoragePayload(store.config),
  });
  store.needsMigration = false;
}

/**
 * Bind storage to an existing text channel, without changing its category or
 * permissions. The user can move the channel and configure role visibility.
 */
export async function selectStorageChannel(client, { guildId, targetId, fallbackDashboardChannelId }) {
  if (!/^\d{16,22}$/.test(String(targetId ?? ''))) {
    throw new Error('No channel selected. Run /tracker storage and choose a text channel in the required target field.');
  }
  const channels = await client.request(`/guilds/${guildId}/channels`);
  if (!Array.isArray(channels)) throw new Error('Could not retrieve the server channel list.');
  let target = channels.find(channel => channel.id === targetId);
  if (!target) {
    // Discord may omit permission-restricted channels from guild listings.
    // Check the selected ID directly before claiming that it does not exist.
    try {
      target = await client.request(`/channels/${targetId}`);
    } catch (error) {
      if (error.status === 403 || error.status === 404) {
        throw new Error('SpicyTracker cannot access that channel. In Edit Channel > Permissions, explicitly allow SpicyTracker View Channel, Read Message History, Send Messages and Manage Channels, then retry.');
      }
      throw error;
    }
  }
  if (target?.guild_id && target.guild_id !== guildId) {
    throw new Error('The selected channel belongs to a different Discord server.');
  }
  if (target?.type !== 0) {
    throw new Error('Select a standard text channel. Categories, threads, forums and voice channels cannot store tracker data.');
  }
  const inspected = await inspectStores(client, guildId);
  if (inspected.some(item => item.readError)) {
    throw new Error('Some existing storage channels are unreadable. Check bot View Channel and Read Message History permissions before moving storage.');
  }
  let targetMessages;
  try {
    targetMessages = await client.request(`/channels/${targetId}/messages?limit=100`);
  } catch (error) {
    if (error.status === 403) {
      throw new Error('SpicyTracker can find the selected channel but cannot read its messages. Allow Read Message History and View Channel for the bot.');
    }
    throw error;
  }
  if (!Array.isArray(targetMessages)) throw new Error('Cannot read the selected storage channel.');
  if (targetMessages.some(message => !parseConfig(message))) {
    throw new Error('Choose an empty dedicated data channel. This channel contains other messages.');
  }
  const targetConfigs = targetMessages.flatMap(message => {
    const config = parseConfig(message);
    return config ? [{ messageId: message.id, config }] : [];
  });
  const configs = [...inspected.flatMap(x => x.configs), ...targetConfigs];
  const active = preferredStore(inspected) || (targetConfigs[0]
    ? { configChannelId: targetId, configMessageId: targetConfigs[0].messageId, config: targetConfigs[0].config } : null);
  const tokenMap = new Map();
  for (const entry of configs) for (const token of entry.config.tokens) {
    tokenMap.set(`${token.chain}:${token.address}`, token);
  }
  if (tokenMap.size > MAX_TOKENS) throw new Error('Combined tracked tokens exceed the ' + MAX_TOKENS + '-token limit; nothing was moved.');
  const base = active?.config || { version: 1, dashboardChannelId: fallbackDashboardChannelId, dashboardMessageId: null, tokens: [] };
  if (!/^\d{16,22}$/.test(base.dashboardChannelId)) throw new Error('No valid dashboard channel configured.');
  if (base.dashboardChannelId === targetId) {
    throw new Error('The private data channel cannot also be the public dashboard channel. Choose another text channel.');
  }
  const config = { ...base, tokens: [...tokenMap.values()] };
  const existingMessage = targetMessages.find(message => parseConfig(message));
  const current = existingMessage ? { configChannelId: targetId, configMessageId: existingMessage.id, config } : null;
  if (current) await saveStore(client, current);
  else await client.request(`/channels/${targetId}/messages`, {
    method: 'POST', body: createStoragePayload(config),
  });
  const newTopic = [String(target.topic || '').replace(STORAGE_MARKER, '').trim(), STORAGE_MARKER].filter(Boolean).join(' · ').slice(0, 1024);
  await client.request(`/channels/${targetId}`, { method: 'PATCH', body: { topic: newTopic } });
  for (const previous of inspected) {
    if (previous.channel.id === targetId || !String(previous.channel.topic || '').includes(STORAGE_MARKER)) continue;
    const oldTopic = String(previous.channel.topic || '').replace(STORAGE_MARKER, '').replace(/ · $/, '').trim();
    try {
      await client.request(`/channels/${previous.channel.id}`, { method: 'PATCH', body: { topic: oldTopic } });
    } catch (error) {
      console.warn('[tracker:storage] Could not clear old channel marker:', previous.channel.id, error.message);
    }
  }
  return { channelId: targetId, tokens: config.tokens.length, reused: Boolean(existingMessage) };
}

export async function cleanupStores(client, guildId) {
  const inspected = await inspectStores(client, guildId);
  const primary = preferredStore(inspected);
  if (!primary) return { kept: null, removed: [], skipped: inspected.map(x => x.channel.id), tokens: 0, reason: 'No readable tracker configuration found; nothing was deleted.' };
  const unique = new Map();
  for (const entry of inspected.flatMap(x => x.configs)) {
    for (const token of entry.config.tokens) {
      if (!token || typeof token.chain !== 'string' || typeof token.address !== 'string') {
        return { kept: primary.configChannelId, removed: [], skipped: [], tokens: 0, reason: 'Invalid stored token; cleanup aborted without deleting anything.' };
      }
      unique.set(`${token.chain}:${token.address}`, token);
    }
  }
  if (unique.size > MAX_TOKENS) return { kept: primary.configChannelId, removed: [], skipped: [], tokens: unique.size, reason: `Combined watchlists contain ${unique.size} tokens (limit ${MAX_TOKENS}). Nothing was deleted.` };
  const newConfig = { ...primary.config, tokens: [...unique.values()] };
  await saveStore(client, { ...primary, config: newConfig });
  const removed = [];
  const skipped = [];
  for (const item of inspected) {
    if (item.channel.id === primary.configChannelId) continue;
    const botOwned = item.channel.topic === STORE_TOPIC || item.channel.topic === `${STORE_TOPIC} · ${STORAGE_MARKER}` || String(item.channel.topic || '').includes(STORAGE_MARKER);
    const onlyConfigMessages = !item.readError && !item.invalidConfig &&
      item.messages.every(m => Boolean(parseConfig(m)));
    if (!botOwned || !onlyConfigMessages) {
      skipped.push(item.channel.id);
      continue;
    }
    try {
      await client.request(`/channels/${item.channel.id}`, { method: 'DELETE' });
      removed.push(item.channel.id);
    } catch (error) {
      console.warn('[tracker:cleanup] Could not delete redundant channel:', item.channel.id, error.message);
      skipped.push(item.channel.id);
    }
  }
  return { kept: primary.configChannelId, removed, skipped, tokens: unique.size };
}

export function formatCompact(n, { usd = false } = {}) {
  if (n === null || n === undefined || n === '') return 'N/A';
  const number = Number(n);
  if (!Number.isFinite(number)) return 'N/A';
  const absolute = Math.abs(number);
  let result;
  // Avoid floating-point half-ties (56,005 -> 56.00K) on USD displays.
  const fixedCompact = (divisor) => (Math.round(number / divisor * 100 + Math.sign(number) * 1e-8) / 100).toFixed(2);
  if (absolute >= 1e12) result = `${fixedCompact(1e12)}T`;
  else if (absolute >= 1e9) result = `${fixedCompact(1e9)}B`;
  else if (absolute >= 1e6) result = `${fixedCompact(1e6)}M`;
  else if (absolute >= 1e3) result = `${fixedCompact(1e3)}K`;
  else result = number.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return `${usd ? '$' : ''}${result}`;
}
export function formatPrice(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value <= 0) return 'N/A';
  if (value >= 1) return `$${value.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
  if (value >= 0.0001) return `$${value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
  return '$' + value.toPrecision(5).replace(/e\+?/, 'e')
    .replace(/(\.\d*?[1-9])0+(?=e|$)/, '$1')
    .replace(/\.0+(?=e|$)/, '');
}

// Readable multi-token sections with a separator, edited in one Discord message.
function asChange(value) {if(value==null||value==="")return null;const n=Number(value);return Number.isFinite(n)?n:null;}

function formatChange(value) {const n=asChange(value);return n===null?"—":(n>0?"+":"")+n.toFixed(2)+"%";}


// DESIGN CONTRACT: one edited message, one native embed, vivid brand border,

// dynamic token identities, market-cap-first layout and directional emojis only.

// Discord does not support per-word text colors; price-action emojis carry

// green/red cues while the embed border remains a constant Discord blurple.

function shortAddress(address){const value=String(address??"");return value.length>20?value.slice(0,8)+"…"+value.slice(-6):value;}

function dexChartUrl(pair){const value=String(pair?.url??"");return value.length<=104&&/^https:\/\/dexscreener\.com\/[a-z0-9/_-]+$/i.test(value)?value:null;}

function marketCapText(pair){const mc=Number(pair?.marketCap),fdv=Number(pair?.fdv);if(Number.isFinite(mc)&&mc>0)return "MC "+formatCompact(mc,{usd:true});if(Number.isFinite(fdv)&&fdv>0)return "FDV "+formatCompact(fdv,{usd:true});return "MC N/A";}


// The leading colored square is the entire movement indicator. Adding ▲/▼
// beside it caused wrapped glyphs and made the Discord dashboard hard to scan.
function priceAction(value) {
  const change = asChange(value);
  if (change === null) return '—';
  if (change > 0) return '🟩 ' + formatChange(change);
  if (change < 0) return '🟥 ' + formatChange(change);
  return formatChange(change);
}

// Colorize market data with ANSI in code fences; native headings and links stay outside.
const ANSI={off:'\x1b[0m',green:'\x1b[1;32m',red:'\x1b[1;31m',cyan:'\x1b[1;36m',white:'\x1b[1;37m'};
function color(v,tone=ANSI.white){return tone+v+ANSI.off;}
function code(lines){const ticks=String.fromCharCode(96).repeat(3);return ticks+'ansi\n'+lines.join('\n')+'\n'+ticks;}
function percentChange(v){const n=asChange(v);return n===null?'—':n>0?color('↑ +'+n.toFixed(2)+'%',ANSI.green):n<0?color('↓ '+n.toFixed(2)+'%',ANSI.red):'0.00%';}
// ATH can announce a confirmed breakout only once per token per rolling hour.
export const ATH_ALERT_COOLDOWN_MS=60*60*1000;

// Every strictly higher validated ATH qualifies; there is no percentage floor.

// Preserve the compact dashboard layout. Each standalone separator has one blank
// line above it, including the starting and ending separator.
export function createDashboardEmbeds(entries, clock = new Date()) {
  const tick = String.fromCharCode(96);
  const sections = entries.map(({ token, pair, error }) => {
    const symbol = safeText(pair?.baseToken?.symbol || token.symbol || token.name, 24) || 'Unknown token';
    const chain = safeText(token.chain, 16).toUpperCase();
    const heading = '**' + symbol + '** · ' + chain;
    const chart = dexChartUrl(pair);
    const links = (chart ? '[View chart](' + chart + ') · ' : '') +
      'CA ' + tick + shortAddress(token.address) + tick;
    if (!pair) return [
      heading,
      '*Market data unavailable' + (error ? ' · API error' : ' · No priced pool') + '*',
      links,
    ].join('\n');
    // Discord cannot display ANSI colors inline with normal Markdown. Use
    // native bold values and directional emoji without code-block padding.
    const movement = (value) => {
      const amount = asChange(value);
      if (amount === null) return '—';
      const marker = amount > 0 ? '🟩 ' : amount < 0 ? '🟥 ' : '';
      return marker + '**' + formatChange(amount) + '**';
    };
    return [
      heading,
      '**' + marketCapText(pair) + '** · Liq ' +
        formatCompact(pair.liquidity?.usd, { usd: true }),
      '24h ' + movement(pair.priceChange?.h24) +
        ' · 5m ' + movement(pair.priceChange?.m5),
      'Price **' + formatPrice(pair.priceUsd) + '**',
      links,
    ].join('\n');
  });
  const intro = '**' + entries.length + ' tracked token' +
    (entries.length === 1 ? '' : 's') + '** · Live DEX markets';
  // Every token has its own top and bottom boundary.
  // A blank line separates independent token sections.
  const separator = '────────────────────────────';
  return [{
    description: sections.length
      ? intro + '\n\n' +
        sections.map(section => separator + '\n' + section + '\n' + separator).join('\n\n')
      : 'No tracked tokens. Use /tracker add to begin.',
    color: 0x5865f2,
    footer: { text: 'DEX Screener · Indicative prices · ~1 min refresh' },
    timestamp: clock.toISOString(),
  }];
}

// Preserve the original single-message display for <=12 tokens. Larger
// dashboards use multiple independently edited messages (Discord 4096 limit).
export function createDashboardPages(entries, clock = new Date()) {
  const whole = createDashboardEmbeds(entries, clock);
  if (entries.length <= 12 && whole[0].description.length <= 3900) return [whole];
  const size = 10, pages = [], count = Math.ceil(entries.length / size);
  for (let i = 0; i < count; i++) {
    const embeds = createDashboardEmbeds(entries.slice(i * size, (i + 1) * size), clock);
    embeds[0].description = embeds[0].description.replace(
      /^\*\*\d+ tracked tokens?\*\* · Live DEX markets/,
      '**' + entries.length + ' tracked tokens** · Live DEX markets · ' + (i + 1) + '/' + count);
    if (embeds[0].description.length > 4096) throw new Error('Dashboard page exceeds Discord embed limit');
    pages.push(embeds);
  }
  return pages;
}

function dashboardMessageContent(){return "";}

export async function hydrateTokenSymbols(client,store,{fetcher,entries,persist=true}={}){
 const missing=store.config.tokens.filter(x=>!safeText(x.symbol,24));
 const pairs=entries||(missing.length?await fetchAllPairs(missing,fetcher):[]);
 let changed=false;
 for(const {token,pair} of pairs){
  const symbol=safeText(pair?.baseToken?.symbol,24);
  if(symbol&&symbol!==token.symbol){token.symbol=symbol;changed=true;}
 }
 if(changed&&persist)await saveStore(client,store);
 return changed;
}


/** DEX Screener's free endpoint provides current MC, not verified historical ATH. */
function observedMarketCap(pair) {
  if (pair?.marketCap == null || pair.marketCap === '') return null;
  const mc = Number(pair.marketCap);
  return Number.isFinite(mc) && mc > 0 ? mc : null;
}
export function createHighAlertEmbed(token,pair,previous,current,clock=new Date()){
  const symbol=safeText(pair?.baseToken?.symbol||token.symbol,24)||'Unknown token';
  const chain=safeText(token.chain,16).toUpperCase();
  const gain=(current/previous-1)*100;
  const chart=dexChartUrl(pair);
  const tick=String.fromCharCode(96);
  const manual=Number(token.b);
  return {
    title:'New market-cap high',
    description:[
      '**'+symbol+'** · '+chain,
      code([
        'NEW HIGH '+color(formatCompact(current,{usd:true}),ANSI.green),
        'PREVIOUS '+color(formatCompact(previous,{usd:true})),
        'GAIN     '+color('↑ +'+gain.toFixed(2)+'%',ANSI.green),
        'PRICE    '+color(formatPrice(pair?.priceUsd),ANSI.cyan),
      ]),
      (chart?'[View chart ↗]('+chart+') · ':'')+'CA '+tick+shortAddress(token.address)+tick,
    ].join('\n'),
    color:0x22c55e,
    footer:{text:Number.isFinite(manual)&&manual>0&&previous>=manual?
      'Manually recorded historical ATH · Not independently verified · DEX Screener':
      'Highest observed since tracking began · Not verified lifetime ATH · DEX Screener'},
    timestamp:clock.toISOString(),
  };
}

export async function updateObservedHighs(client, store, entries, { now, persist = true } = {}) {
  let changed = false, alerts = 0;
  const channelId = store.config.athChannelId;
  const clock = typeof now === 'function' ? now() : new Date();
  for (const { token, pair: trackedPair, athPair } of entries) {
    // All alert families and dashboard use the same highest-liquidity pool
    // from this refresh. Rug Watch compares only baselines from that pool.
    const pair = athPair ?? trackedPair;
    const marketCap = observedMarketCap(pair);
    if (marketCap === null) {
      if (token.q) { delete token.q; changed = true; }
      continue; // A missing MC also breaks ATH spike confirmation.
    }
    // DEX Screener can report a different price on another liquid pool.
    // Repeating one misleading quote is not enough when independent pools
    // in the same DEX response materially disagree.
    if (pair?._athPoolConsensus?.discordant) {
      if (token.q) { delete token.q; changed = true; }
      continue;
    }
    if(channelId&&(!poolKey(pair)||!(Number(pair?.priceUsd)>0)||!Number.isFinite(Number(pair?.priceUsd)))){
      if(token.q){delete token.q;changed=true;}continue;
    }
    const previous = Number(token.h);
    if (!Number.isFinite(previous) || previous <= 0) {
      token.h = marketCap;
      token.a = marketCap;
      changed = true;
      continue;
    }
    const lastNotified = Number(token.a);
    if (!Number.isFinite(lastNotified) || lastNotified <= 0) {
      token.a = previous;
      changed = true;
    }
    // Every strictly higher market-cap high qualifies (no minimum gain).
    // Verify the HIGH over three consecutive readings from the same DEX pool
    // before ever recording it in ATH history or publishing it. This also
    // prevents a false reading during cooldown from contaminating token.h.
    const manual = Number(token.b);
    const manualHigh = Number.isFinite(manual) && manual > 0 ? manual : 0;
    const baseline = Math.max(Number(token.a) || previous, manualHigh);
    const alertedAt = Number(token.t) || 0;
    const cooldownEnded = !alertedAt ||
      clock.getTime() - alertedAt * 1000 >= ATH_ALERT_COOLDOWN_MS;
    if (marketCap <= previous) {
      if (token.q) { delete token.q; changed = true; }
      continue;
    }
    if (channelId) {
      // A source without an identifiable pool and positive price is not
      // verifiable, even when DEX Screener returns a market-cap number.
      const key = poolKey(pair);
      const price = Number(pair?.priceUsd);
      if (!key || !Number.isFinite(price) || price <= 0) {
        if (token.q) { delete token.q; changed = true; }
        continue;
      }
      const ts = Math.floor(clock.getTime() / 1000);
      const pending = Array.isArray(token.q) ? token.q : null;
      const lastAt = Number(pending?.[4]) || Number(pending?.[0]) || 0;
      const elapsed = ts - lastAt;
      const firstCap = Number(pending?.[2]) || 0;
      // A sustained high must remain near the first observed high; a single
      // wick or a fluctuating bad DEX value restarts verification.
      const stable = firstCap > 0 &&
        marketCap >= firstCap * 0.90 && marketCap <= firstCap * 1.10;
      const firstPrice=Number(pending?.[5]);
      const ratioStable=firstPrice>0&&firstCap>0&&Math.abs((marketCap/price)/(firstCap/firstPrice)-1)<=0.20;
      const consecutive = Boolean(pending && pending[1] === key && stable && ratioStable &&
        elapsed >= 30 && elapsed <= 150 && ts - Number(pending[0]) <= 360);
      const checks = consecutive ? (Number(pending[3]) || 1) + 1 : 1;
      if (checks < 3) {
        token.q = consecutive
          ? [pending[0], key, firstCap, checks, ts, firstPrice]
          : [ts, key, marketCap, 1, ts, price];
        changed = true;
        continue; // A pending sample never changes token.h or posts.
      }
      delete token.q;
      changed = true;
    } else if (token.q) {
      delete token.q;
      changed = true;
    }
    // The ATH comparison is based entirely on the primary market price/cap
    // from this minute's ORIGINAL DEX call. No pair recheck or extra API call.
    const eligible = Boolean(channelId) && cooldownEnded &&
      marketCap > Math.max(previous, manualHigh, baseline);
    token.h = marketCap;
    changed = true;
    if (!eligible) continue;
    try {
      await client.request('/channels/' + channelId + '/messages', {
        method: 'POST',
        body: { embeds: [createHighAlertEmbed(token, pair, baseline, marketCap, clock)], allowed_mentions: { parse: [] } },
      });
      // Save enough context to diagnose which pool/price caused the NEXT ATH
      // without needing old runtime logs or another market-data provider.
      // token.t and token.a already retain timestamp and MC; store only
      // the market source fields that those records do not contain.
      token.y = [poolKey(pair), Number(pair.priceUsd),
        Math.round(Number(pair.liquidity?.usd) || 0)];
      console.info('[tracker:ath:published] token=', token.address,
        'pool=', pair.pairAddress, 'previousATH=', baseline, 'price=', pair.priceUsd,
        'marketCap=', marketCap, 'poolLiquidity=', pair.liquidity?.usd,
        'manuallyRecordedATH=', manualHigh);
      token.a = marketCap;
      token.t = Math.floor(clock.getTime()/1000);
      alerts++;
    } catch (error) {
      token.h = previous;
      console.error('[tracker:ath] Alert could not be posted for', token.chain, error.message);
    }
  }
  if (changed && persist) await saveStore(client, store);
  return { alerts, athEnabled: Boolean(channelId) };
}

// DEX market data can flag a possible liquidity pull; it cannot prove fraud.
// Trigger only on fresh samples from the SAME pool (not a pool migration).
export const RUG_MIN_BASE_LIQUIDITY_USD = 5000;
export const RUG_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const RUG_MAX_SAMPLE_GAP_MS = 15 * 60 * 1000;
const RUG_MAX_ALERTS_PER_REFRESH = 5;

export function createRugAlertEmbed(token, pair, beforeLiquidity, beforePrice, clock = new Date(), elapsed = null) {
  const nowLiquidity = Number(pair.liquidity?.usd);
  const nowPrice = Number(pair.priceUsd);
  const liqDrop = (1 - nowLiquidity / beforeLiquidity) * 100;
  const priceDrop = Number.isFinite(nowPrice) && nowPrice > 0 ? (1 - nowPrice / beforePrice) * 100 : null;
  const symbol = safeText(pair.baseToken?.symbol || token.symbol, 24) || 'Unknown token';
  const chart = dexChartUrl(pair);
  const tick = String.fromCharCode(96);
  return {
    title: '⚠️ Suspected rug · Liquidity collapse',
    description: [
      '**' + symbol + '** · ' + safeText(token.chain, 16).toUpperCase(),
      'Liquidity (USD): **' + formatCompact(beforeLiquidity, { usd: true }) + '** → **' +
        formatCompact(nowLiquidity, { usd: true }) + '** (🟥 -' + liqDrop.toFixed(1) + '%)',
      ...(elapsed!=null?['Sampled over **'+(elapsed/60).toFixed(1)+' min** from the same pool.']:[]),
      ...(liqDrop >= 90 ? ['**Severe liquidity collapse (≥90%)**'] : []),
      'Price: **' + formatPrice(beforePrice) + '** → **' +
        (priceDrop === null ? 'Unavailable**' : formatPrice(nowPrice) + '** (' + (priceDrop > 0 ? '🟥 -' : '+') + Math.abs(priceDrop).toFixed(1) + '%)'),
      (chart ? '[View chart](' + chart + ') · ' : '') +
        'CA ' + tick + shortAddress(token.address) + tick,
    ].join('\n'),
    color: 0xef4444,
    footer: { text: 'Suspicious market activity only · Not proof of fraud · DEX Screener sampled data' },
    timestamp: clock.toISOString(),
  };
}

export const EARLY_LIQUIDITY_DROP_PCT = 30;
export const EARLY_LIQUIDITY_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const EARLY_LIQUIDITY_CONFIRM_MAX_SECONDS = 150;

export function createEarlyLiquidityAlertEmbed(token, pair, beforeLiquidity, clock = new Date(), elapsed = null) {
  const nowLiquidity = Number(pair.liquidity?.usd);
  const dropPct = (1 - nowLiquidity / beforeLiquidity) * 100;
  const symbol = safeText(pair.baseToken?.symbol || token.symbol, 24) || 'Unknown token';
  const chart = dexChartUrl(pair);
  const tick = String.fromCharCode(96);
  return {
    title: '⚠️ Early Liquidity Warning',
    description: [
      '**' + symbol + '** · ' + safeText(token.chain, 16).toUpperCase(),
      'Liquidity (USD): **' + formatCompact(beforeLiquidity, { usd: true }) +
        '** → **' + formatCompact(nowLiquidity, { usd: true }) +
        '** (🟥 -' + dropPct.toFixed(1) + '%)',
      'Price: **' + formatPrice(pair.priceUsd) + '**',
      ...(elapsed!=null?['Sampled over **'+(elapsed/60).toFixed(1)+' min** from the same pool.']:[]),
      'Confirmed in two consecutive valid market readings from the same pool.',
      (chart ? '[View chart](' + chart + ') · ' : '') +
        'CA ' + tick + shortAddress(token.address) + tick,
    ].join('\n'),
    color: 0xf59e0b,
    footer: { text: 'Early warning · USD liquidity also changes with market prices · Not proof of LP withdrawal or rug' },
    timestamp: clock.toISOString(),
  };
}

// Confirm a missing pool twice; an API failure is not a liquidity drain.
function missingPoolEmbed(token, prior, clock) {
  return {
    title: '⚠️ Possible liquidity removal · Pool missing',
    description: [
      '**' + safeText(token.symbol || token.address,24) + '** · ' + safeText(token.chain,16).toUpperCase(),
      'Previously monitored pool: ' + prior[0],
      'Last known liquidity: **' + formatCompact(prior[1],{usd:true}) + '**',
      'Pool absent from two consecutive successful DEX Screener responses.',
      'Liquidity is unknown; pool migration or incomplete API indexing is possible.',
    ].join('\n'),
    color: 0xef4444,
    footer: { text: 'Possible liquidity removal · Not proof of fraud · DEX Screener sampled data' },
    timestamp: clock.toISOString(),
  };
}

function rugReference(token,ts) {
  const r=Array.isArray(token.r)?token.r:null,w=token.w;
  if(r&&ts-Number(r[3])>RUG_MAX_SAMPLE_GAP_MS/1000&&Array.isArray(w)&&
    Number(w[0])>Number(r[3])&&ts-Number(w[0])>=0&&
    ts-Number(w[0])<=RUG_MAX_SAMPLE_GAP_MS/1000&&
    Number(w[1])>=RUG_MIN_BASE_LIQUIDITY_USD&&Number(w[2])>0)
    return [r[0],w[1],w[2],w[0],r[4]||0,0,r[6]||0];
  return r;
}

export async function updateRugWatch(client, store, entries, { now, persist = true } = {}) {
  const channelId = store.config.rugChannelId;
  if (!channelId) return { rugAlerts: 0, earlyLiquidityAlerts: 0, rugEnabled: false };
  const clock = typeof now === 'function' ? now() : new Date();
  const ts = Math.floor(clock.getTime()/1000);
  let rugAlerts=0, earlyLiquidityAlerts=0, changed=false;
  for (const { token, pair, previousRugPair, poolDataAvailable, error } of entries) {
    const prior=rugReference(token,ts);
    if(prior&&prior!==token.r){token.r=prior;delete token.w;changed=true;}
    const lastRugAt = Number(prior?.[4]) || 0, earlyAt = Number(prior?.[6]) || 0;
    const oldLiquidity=Number(prior?.[1]), oldPrice=Number(prior?.[2]);
    const age=ts-(Number(prior?.[3])||0);
    const healthy=oldLiquidity>=RUG_MIN_BASE_LIQUIDITY_USD && Number.isFinite(oldPrice) && oldPrice>0;
    const recent=Boolean(prior && age>0 && age<=RUG_MAX_SAMPLE_GAP_MS/1000);
    const cooldown=lastRugAt>0 && ts-lastRugAt<RUG_ALERT_COOLDOWN_MS/1000;
    const key=poolKey(pair), same=Boolean(key && key===prior?.[0]);
    const liq=pair?.liquidity?.usd==null?NaN:Number(pair.liquidity.usd),price=Number(pair?.priceUsd);
    const valid=Boolean(key && Number.isFinite(liq) && liq>=0 && Number.isFinite(price) && price>0);
    const baseline=(rugAt=lastRugAt,warnAt=earlyAt)=>{
      delete token.w;
      if (valid) { token.r=[key,Math.round(liq*100)/100,Number(price.toPrecision(9)),ts,rugAt,0,warnAt]; changed=true; }
      else if (prior) { token.r=[prior[0],0,oldPrice,ts,rugAt,0,warnAt]; changed=true; }
    };
    const pending=(value=0,warnAt=earlyAt)=>{
      if (prior && (Number(prior[5]||0)!==value || warnAt!==earlyAt)) {
        token.r=[...prior.slice(0,5),value,warnAt]; changed=true;
      }
    };
    if (error) { pending(); continue; }
    if(prior&&age<=0)continue;
    if (!recent || !healthy) { if(valid) baseline(); else pending(); continue; }
    // Check the old pool against its own baseline before accepting a new main pool.
    const observed=same?pair:previousRugPair;
    if (!observed) {
      if (!poolDataAvailable) { if(valid) baseline(); else pending(); continue; }
      if (cooldown) { baseline(); continue; }
      const p=Number(prior[5])||0, elapsed=ts+p;
      if (p<0 && elapsed>=30 && elapsed<=EARLY_LIQUIDITY_CONFIRM_MAX_SECONDS) {
        if (rugAlerts+earlyLiquidityAlerts>=RUG_MAX_ALERTS_PER_REFRESH) continue;
        try {
          await client.request('/channels/'+channelId+'/messages',{
            method:'POST',body:{embeds:[missingPoolEmbed(token,prior,clock)],allowed_mentions:{parse:[]}},
          });
          rugAlerts++; baseline(ts);
          console.info('[tracker:rug:missing] token=',token.address,'pool=',prior[0],'previousLiquidity=',oldLiquidity);
        } catch(e) { console.error('[tracker:rug] Could not alert for',token.address,e.message); }
      } else if(p>=0 || elapsed>EARLY_LIQUIDITY_CONFIRM_MAX_SECONDS) pending(-ts);
      continue;
    }
    const current=observed.liquidity?.usd==null?NaN:Number(observed.liquidity.usd);
    if (!Number.isFinite(current) || current<0) { pending(); continue; }
    // Stagger a second valid liquidity reference halfway through the 15m
    // window. This retains a recent high through primary-anchor expiry.
    if(same&&valid&&age>=450&&(!token.w||liq>=Number(token.w[1]))){
      token.w=[ts,Math.fround(liq),Math.fround(price)];changed=true;
    }
    const drop=(1-current/oldLiquidity)*100;
    if (drop>=60-0.00001) {
      if (cooldown) { if(valid) baseline(); else pending(); continue; }
      if (rugAlerts+earlyLiquidityAlerts>=RUG_MAX_ALERTS_PER_REFRESH) continue;
      try {
        await client.request('/channels/'+channelId+'/messages',{
          method:'POST',body:{embeds:[createRugAlertEmbed(token,observed,oldLiquidity,oldPrice,clock,age)],allowed_mentions:{parse:[]}},
        });
        rugAlerts++;
        if(valid) baseline(ts);
        else { token.r=[prior[0],current,oldPrice,ts,ts,0,earlyAt]; delete token.w;changed=true; }
        console.info('[tracker:rug:published] token=',token.address,'pool=',observed.pairAddress,
          'previousLiquidity=',oldLiquidity,'liquidity=',current,'dropPct=',drop);
      } catch(e) { console.error('[tracker:rug] Could not alert for',token.address,e.message); }
      continue;
    }
    const earlyCooldown=earlyAt>0 && ts-earlyAt<EARLY_LIQUIDITY_COOLDOWN_MS/1000;
    if (drop>=EARLY_LIQUIDITY_DROP_PCT-0.00001 && !earlyCooldown) {
      const p=Number(prior[5])||0, elapsed=ts-p;
      if(p>0 && elapsed>=30 && elapsed<=EARLY_LIQUIDITY_CONFIRM_MAX_SECONDS) {
        if(rugAlerts+earlyLiquidityAlerts>=RUG_MAX_ALERTS_PER_REFRESH) continue;
        try {
          await client.request('/channels/'+channelId+'/messages',{
            method:'POST',body:{embeds:[createEarlyLiquidityAlertEmbed(token,observed,oldLiquidity,clock,age)],allowed_mentions:{parse:[]}},
          });
          earlyLiquidityAlerts++;
          if(!same && valid) baseline(lastRugAt,ts); else pending(0,ts);
          console.info('[tracker:liquidity:published] token=',token.address,'pool=',observed.pairAddress,
            'previousLiquidity=',oldLiquidity,'liquidity=',current,'dropPct=',drop);
        } catch(e) { console.error('[tracker:liquidity] Could not post early warning for',token.address,e.message); }
      } else if(p<=0 || elapsed>EARLY_LIQUIDITY_CONFIRM_MAX_SECONDS) pending(ts);
      continue;
    }
    if(valid&&(!same||liq>=oldLiquidity))baseline();else pending();
  }
  if(changed && persist) await saveStore(client,store);
  return {rugAlerts,earlyLiquidityAlerts,rugEnabled:true};
}

// DEX Screener reports rolling price changes and buy/sell transaction counts.
// A selloff means bearish trading pressure, NOT a proven rug or liquidity pull.
// Reuse the market data already fetched for the once-per-minute dashboard.
export const SELLOFF_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const SELLOFF_MAX_ALERTS_PER_REFRESH = 5;
export const SELLOFF_RULES = Object.freeze({
  m5: { minPriceDropPct: 15, minTransactions: 3 },
  h1: { minPriceDropPct: 25, minTransactions: 5 },
  h6: { minPriceDropPct: 40, minTransactions: 10 },
});

const SELL_WINDOWS=['m5','h1','h6'], SELL_DURATIONS=[300,3600,21600];
const SELL_MAX_SAMPLE_GAP=150;

// v: [last timestamp, pool key, last price, time/price anchors for 5m,1h,6h].
// Anchors are actual sampled highs within each horizon, not exact rolling
// chart percentages. Expired anchors fall back to the last fresh sample.
function selloffAnchors(token,pair,ts) {
  const v=token.v,key=poolKey(pair),price=Number(pair?.priceUsd);
  if(!key||!Number.isFinite(price)||price<=0)return null;
  const valid=Array.isArray(v)&&v.length>=9&&v[1]===key&&
    ts>Number(v[0])&&ts-Number(v[0])<=SELL_MAX_SAMPLE_GAP&&
    Number.isFinite(Number(v[2]))&&Number(v[2])>0;
  return {key,price,v:valid?v:null};
}

// Keep a second, staggered high in each window. When the oldest high
// expires the newer anchor survives, instead of throwing away the decline.
function priceCandidates(v,i,ts) {
  if(!v)return [];
  const duration=SELL_DURATIONS[i];
  return [[Number(v[3+i*2]),Number(v[4+i*2])],
    [Number(v[9+i*2]),Number(v[10+i*2])],[Number(v[0]),Number(v[2])]]
    .filter(([at,p])=>at>0&&ts>=at&&ts-at<=duration&&Number.isFinite(p)&&p>0);
}
function highestSample(rows) {
  return rows.reduce((best,row)=>!best||row[1]>best[1]||(row[1]===best[1]&&row[0]<best[0])?row:best,null);
}

export function sampledSelloffChanges(token,pair,clock=new Date()) {
  const ts=Math.floor(clock.getTime()/1000),state=selloffAnchors(token,pair,ts);
  const changes={},evidence={};
  if(!state?.v)return {changes,evidence};
  const {price,v}=state;
  for(let i=0;i<SELL_WINDOWS.length;i++){
    const rows=priceCandidates(v,i,ts).filter(([at])=>ts-at>=30&&
      (i===0||ts-at>SELL_DURATIONS[i-1]));
    const best=highestSample(rows);
    if(!best)continue;
    const [at,before]=best,elapsed=ts-at;
    changes[SELL_WINDOWS[i]]=(price/before-1)*100;
    evidence[SELL_WINDOWS[i]]={before,price,elapsed};
  }
  return {changes,evidence};
}

function recordSelloffSample(token,pair,ts) {
  const state=selloffAnchors(token,pair,ts);
  if(!state){if(token.v){delete token.v;return true;}return false;}
  if(Array.isArray(token.v)&&Number(token.v[0])>=ts)return false;
  const {key,price,v}=state,rounded=Math.fround(price);
  if(!Number.isFinite(rounded)||rounded<=0){if(token.v){delete token.v;return true;}return false;}
  const next=[ts,key,rounded],backups=[];
  for(let i=0;i<SELL_WINDOWS.length;i++){
    const rows=[...priceCandidates(v,i,ts),[ts,rounded]];
    const best=highestSample(rows);
    // Preserve a younger high once the primary is halfway to expiry.
    const backup=highestSample(rows.filter(([at])=>at>best[0]&&
      at>=best[0]+SELL_DURATIONS[i]/2));
    next.push(...best);
    backups.push(...(backup||[0,0]));
  }
  token.v=[...next,...backups];
  token.p=key;
  return true;
}

export function detectSampledSelloff(token,pair,clock=new Date()) {
  const {changes,evidence}=sampledSelloffChanges(token,pair,clock);
  const signal=detectLargeSelloff(pair,changes);
  return signal?{...signal,...evidence[signal.window]}:null;
}

// Only explicit measured changes are eligible. No fallback to API percentages.
export function detectLargeSelloff(pair,measuredChanges) {
  if (!pair) return null;
  for (const window of ['m5','h1','h6']) {
    const rule = SELLOFF_RULES[window];
    const change = measuredChanges?.[window];
    const buysRaw = pair.txns?.[window]?.buys;
    const sellsRaw = pair.txns?.[window]?.sells;
    if(change==null || !Number.isFinite(Number(change))) continue;
    const priceChange=Number(change), buys=buysRaw==null?NaN:Number(buysRaw),
      sells=sellsRaw==null?NaN:Number(sellsRaw);
    const valid=Number.isSafeInteger(buys)&&Number.isSafeInteger(sells)&&buys>=0&&sells>=0;
    // A selloff requires reported selling activity. Extreme drops bypass the
    // minimum trade count only, never the requirement for valid sell counts.
    if(!valid || sells===0) continue;
    if(window==='m5' && priceChange<=-25+0.00001) return {window,priceChange,buys,sells};
    if(priceChange>-rule.minPriceDropPct+0.00001 || buys+sells<rule.minTransactions) continue;
    return {window,priceChange,buys,sells};
  }
  return null;
}

export function createSelloffAlertEmbed(token, pair, signal, clock = new Date()) {
  const symbol = safeText(pair?.baseToken?.symbol || token.symbol || token.name, 24) || 'Unknown token';
  const chain = safeText(token.chain, 16).toUpperCase();
  const chart = dexChartUrl(pair);
  const tick = String.fromCharCode(96);
  const period = signal.window === 'm5' ? '5 minutes' : signal.window === 'h1' ? '1 hour' : '6 hours';
  const ratio = signal.buys == null || signal.sells == null ? 'Unavailable' : signal.buys > 0 ? (signal.sells / signal.buys).toFixed(2) + '×' : 'No buys';
  return {
    title: signal.window === 'h6' ? '🟥 Slow Bleed Detected' : '🟥 Large Selloff Detected',
    description: [
      '**' + symbol + '** · ' + chain,
      'Price change (' + (signal.elapsed!=null?'within ':'') + period + '): **' + signal.priceChange.toFixed(2) + '%**',
      ...(signal.elapsed!=null?[
        'Sampled over **'+(signal.elapsed/60).toFixed(1)+' min**: **'+formatPrice(signal.before)+'** → **'+formatPrice(signal.price)+'**',
        'Trade counts: DEX Screener '+period+' window',
      ]:[]),
      'Buys: **' + (signal.buys?.toLocaleString('en-US') ?? 'Unavailable') +
        '** · Sells: **' + (signal.sells?.toLocaleString('en-US') ?? 'Unavailable') + '**',
      'Sell-to-buy transaction ratio: **' + ratio + '**',
      'Price: **' + formatPrice(pair?.priceUsd) + '** · Liq ' +
        formatCompact(pair?.liquidity?.usd, { usd: true }),
      (chart ? '[View chart](' + chart + ') · ' : '') +
        'CA ' + tick + shortAddress(token.address) + tick,
    ].join('\n'),
    color: 0xef4444,
    footer: { text: 'Trading-pressure warning · Sell/buy counts are transactions, not USD volume · Not proof of a rug' },
    timestamp: clock.toISOString(),
  };
}

export async function updateLargeSelloffs(client, store, entries, { now, persist = true } = {}) {
  const channelId = store.config.selloffChannelId;
  if (!channelId) return { selloffAlerts: 0, selloffEnabled: false };
  const clock = typeof now === 'function' ? now() : new Date();
  const timestamp = Math.floor(clock.getTime() / 1000);
  let alerts = 0, changed = false;
  for (const { token, pair } of entries) {
    const signal=detectSampledSelloff(token,pair,clock);
    if(recordSelloffSample(token,pair,timestamp))changed=true;
    if(!signal)continue;
    const lastAlert = Number(token.s) || 0;
    if (lastAlert && clock.getTime() - lastAlert * 1000 < SELLOFF_ALERT_COOLDOWN_MS) continue;
    if (alerts >= SELLOFF_MAX_ALERTS_PER_REFRESH) continue;
    try {
      await client.request('/channels/' + channelId + '/messages', {
        method: 'POST',
        body: { embeds: [createSelloffAlertEmbed(token, pair, signal, clock)],
          allowed_mentions: { parse: [] } },
      });
      console.info('[tracker:selloff:published] token=',token.address,'pool=',pair.pairAddress,'window=',signal.window,'priceChange=',signal.priceChange,'buys=',signal.buys,'sells=',signal.sells,'baselinePrice=',signal.before,'currentPrice=',signal.price,'elapsedSeconds=',signal.elapsed,'dexReportedChange=',pair.priceChange?.[signal.window]);
      token.s = timestamp; // Compact per-token cooldown; persists in private store.
      changed = true;
      alerts++;
    } catch (error) {
      console.error('[tracker:selloff] Could not post warning for', token.chain, error.message);
      // No cooldown after failure: retry on next refresh.
    }
  }
  if (changed && persist) await saveStore(client, store);
  return { selloffAlerts: alerts, selloffEnabled: true };
}

// Keep a compact per-token record of the most recent attempted market check:
// [checkedAtSeconds, 0=OK/1=no pool/2=API failure, poolSwitchedFlag].
// This enables diagnostics even when a later manual DEX lookup fails.
export function captureMarketDiagnostics(entries, clock = new Date()) {
  const ts = Math.floor(clock.getTime() / 1000);
  for (const { token, pair, error } of entries) {
    const current = poolKey(pair);
    const previous = token.p || token.r?.[0] || '';
    const switched = Boolean(current && previous && current !== previous);
    if (current) token.p = current;
    if (switched || !pair) delete token.q;
    // A missing market sample cannot complete a two-reading ATH confirmation.
    token.d = [ts, pair ? 0 : error ? 2 : 1, switched ? 1 : 0];
  }
}

// Read current stored state once before committing refreshed observations.
// Preserve channel configuration and token removals made during this refresh,
// and merge monotonic ATH/cooldown history. This lowers stale-write risk; since
// Discord does not offer conditional edits, it isn't a distributed CAS lock.
export async function saveRefreshState(client, store) {
  const url = '/channels/' + store.configChannelId + '/messages/' + store.configMessageId;
  try {
    const remoteMessage = await client.request(url, { allow404: true });
    const latest = parseConfig(remoteMessage);
    if (latest) {
      const localByKey = new Map(store.config.tokens.map(t => [t.chain + ':' + t.address, t]));
      const mergeMax = (a,b) => Math.max(Number(a) || 0, Number(b) || 0);
      const tokens = latest.tokens.map(remote => {
        const local = localByKey.get(remote.chain + ':' + remote.address);
        if (!local) return remote; // do not resurrect tokens removed by a command
        const merged = { ...remote };
        // Administrator-initiated ATH rebaselines must be honored even if a
        // refresh began with an older (and potentially false) high. Cooldowns
        // for other alert families remain monotonic.
        const localReset = Number(local.z) || 0;
        const remoteReset = Number(remote.z) || 0;
        if (localReset !== remoteReset) {
          const resetState = localReset > remoteReset ? local : remote;
          for (const property of ['h', 'a', 't']) {
            if (resetState[property] !== undefined) merged[property] = resetState[property];
            else delete merged[property];
          }
          merged.z = Math.max(localReset, remoteReset);
          if (resetState.y) merged.y = resetState.y;
          else delete merged.y;
        } else {
          for (const property of ['h', 'a', 't']) {
            const value = mergeMax(local[property], remote[property]);
            if (value) merged[property] = value;
          }
          const localAuditTime = Array.isArray(local.y) ? Number(local.t) || 0 : 0;
          const remoteAuditTime = Array.isArray(remote.y) ? Number(remote.t) || 0 : 0;
          if (localAuditTime > remoteAuditTime) merged.y = local.y;
          else if (remoteAuditTime > 0) merged.y = remote.y;
          else delete merged.y;
        }
        merged.s = mergeMax(local.s, remote.s) || undefined;
        if (!merged.b && local.b) merged.b = local.b;
        const older = Array.isArray(remote.r) ? remote.r : null;
        const newer = Array.isArray(local.r) ? local.r : null;
        if (newer || older) {
          const preferred = !older ? newer : !newer ? older :
            Number(newer[3] || 0) >= Number(older[3] || 0) ? newer : older;
          if (preferred) {
            merged.r = [...preferred];
            merged.r[4] = mergeMax(newer?.[4], older?.[4]);
            if (newer?.[5] || older?.[5]) merged.r[5] = Number(preferred?.[5]) || 0;
            merged.r[6] = mergeMax(newer?.[6], older?.[6]);
          }
        }
        const remoteAt = Number(remote.d?.[0]) || 0;
        const localAt = Number(local.d?.[0]) || 0;
        if (localAt >= remoteAt && Array.isArray(local.d)) {
          merged.d = local.d;
          if (local.p) merged.p = local.p;
          // Do not bring back a pending ATH candidate from before a reset.
          if (localReset >= remoteReset) {
            if (local.q) merged.q = local.q;
            else delete merged.q;
          }
          if(Array.isArray(local.v))merged.v=local.v;
          else delete merged.v;
          if(Array.isArray(local.w)&&local.r?.[0]===merged.r?.[0]&&local.r?.[3]===merged.r?.[3])merged.w=local.w;
          else delete merged.w;
          if (local.symbol) merged.symbol = local.symbol;
        }
        return merged;
      });
      store.config = { ...latest, tokens };
    }
  } catch (error) {
    // Some test clients and transient Discord requests cannot read by message
    // ID. The regular save remains available, but a concurrent writer may race.
    console.warn('[tracker:reconcile] Could not reload latest storage', error.message);
  }
  await saveStore(client, store);
}

export function buildAlertDiagnostics(token, pair, config, clock = new Date(), lookupError = null) {
  const symbol = safeText(token.symbol || pair?.baseToken?.symbol || token.address, 24) || 'Unknown token';
  const d = Array.isArray(token.d) ? token.d : [];
  const lastAt = Number(d[0]) || 0;
  const status = d[1] === 0 ? 'Market data OK' : d[1] === 1 ? 'No priced pool' :
    d[1] === 2 ? 'DEX API error' : 'No saved sample yet';
  const pool = poolKey(pair) || token.p || token.r?.[0] || 'Unknown';
  const sell=detectSampledSelloff(token,pair,clock);
  const sampled=sampledSelloffChanges(token,pair,clock).changes;
  const sellWindows = pair ? ['m5', 'h1', 'h6'].map((window, i) => {
    const change = sampled[window], counts = pair.txns?.[window];
    const pct = change == null || !Number.isFinite(Number(change)) ? 'n/a' :
      Number(change).toFixed(1) + '%';
    const buys = Number.isSafeInteger(Number(counts?.buys)) && counts?.buys != null ? counts.buys : '?';
    const sells = Number.isSafeInteger(Number(counts?.sells)) && counts?.sells != null ? counts.sells : '?';
    return ['5m','1h','6h'][i] + ' ' + pct + ' · ' + buys + 'B/' + sells + 'S';
  }).join(' | ') : '';
  const sellCooldown = token.s && clock.getTime() - Number(token.s) * 1000 < SELLOFF_ALERT_COOLDOWN_MS;
  const mc = observedMarketCap(pair);
  const athBase = Math.max(Number(token.h) || 0, Number(token.b) || 0);
  const athCooldown = token.t && clock.getTime() - Number(token.t) * 1000 < ATH_ALERT_COOLDOWN_MS;
  const before=rugReference(token,Math.floor(clock.getTime()/1000))||[];
  const age = clock.getTime() / 1000 - (Number(before[3]) || 0);
  const samePool = Boolean(pair && before[0] && before[0] === pool);
  const baseline = Number(before[1]);
  const liquidity = pair?.liquidity?.usd == null ? NaN : Number(pair.liquidity.usd);
  const drop = samePool && age > 0 && age <= 900 && baseline >= RUG_MIN_BASE_LIQUIDITY_USD &&
    Number.isFinite(liquidity) ? (1 - liquidity / baseline) * 100 : null;
  const historicalPrice = Number(before[2]);
  const livePrice = Number(pair?.priceUsd);
  const priceDrop = drop != null && historicalPrice > 0 && Number.isFinite(livePrice)
    ? (1 - livePrice / historicalPrice) * 100 : null;
  const meetsCritical = drop !== null && drop >= 60;
  const meetsEarly = drop !== null && !meetsCritical && drop >= EARLY_LIQUIDITY_DROP_PCT;
  const athNotificationBaseline = Math.max(Number(token.a) || Number(token.h) || 0,
    Number(token.b) || 0);
  const athEligible = mc !== null && mc > (Number(token.h) || 0) &&
    mc > athNotificationBaseline;
  const criticalCooldown = before[4] && clock.getTime() - Number(before[4]) * 1000 < RUG_ALERT_COOLDOWN_MS;
  const earlyCooldown = before[6] && clock.getTime() - Number(before[6]) * 1000 < EARLY_LIQUIDITY_COOLDOWN_MS;
  const parts = [
    '**Alert Diagnostics · ' + symbol + '**',
    'Last scheduled check: ' + (lastAt ? '<t:' + lastAt + ':R> · ' + status +
      (clock.getTime() / 1000 - lastAt > 180 ? ' · ⚠️ Refresh overdue' : '') : 'Not yet sampled'),
    'Selected pool: ' + String.fromCharCode(96) + safeText(pool, 24) + String.fromCharCode(96) +
      (d[2] ? ' · changed on latest check' : ''),
    'Live lookup: ' + (lookupError ? 'API error: ' + safeText(lookupError, 75) :
      pair ? 'Market data available' : 'No priced pool'),
    '**Selloff:** ' + (!config.selloffChannelId ? 'Disabled' : !pair ? 'Unavailable · market data missing' :
      sell ? (sell.window + ' conditions met' + (sellCooldown ? ' · cooldown active' : ' · eligible now')) :
      Object.keys(sampled).length ? 'No sampled decline meets a selloff rule' : 'Waiting for comparable same-pool price samples') +
      (token.s ? ' · last alert <t:' + Number(token.s) + ':R>' : ''),
    ...(sellWindows ? ['Sampled windows: ' + sellWindows] : []),
    '**Rug/Liquidity:** ' + (!config.rugChannelId ? 'Disabled' :
      drop === null ? 'No recent same-pool baseline; waiting for samples' :
      drop.toFixed(1) + '% USD liquidity drop from baseline' +
        (meetsCritical ? ' · CRITICAL threshold met' :
          meetsEarly ? ' · early-warning threshold met' : ' · below warning thresholds') +
        ' · sampled over '+(age/60).toFixed(1)+'m' +
        (criticalCooldown ? ' · critical cooldown' : '') +
        (earlyCooldown ? ' · early-warning cooldown' : '') +
        (before[5] > 0 ? ' · confirmation pending' : before[5] < 0 ? ' · previous pool missing, confirmation pending' : '')),
    ...(Array.isArray(token.y) && token.y.length >= 3 && Number(token.t) > 0 ?
      ['Last ATH source: <t:' + Number(token.t) + ':f> · pool ' +
        String.fromCharCode(96) + safeText(String(token.y[0]), 24) + String.fromCharCode(96) +
        ' · MC ' + formatCompact(Number(token.a), { usd: true }) +
        ' · price ' + formatPrice(token.y[1]) +
        ' · liquidity ' + formatCompact(Number(token.y[2]), { usd: true })] : []),
    '**ATH:** ' + (!config.athChannelId ? 'Notifications off' :
      pair?._athPoolConsensus?.discordant ? 'Blocked · conflicting prices across liquid DEX pools' :
      mc == null ? 'No live market cap' :
      'MC ' + formatCompact(mc, {usd:true}) + ' · recorded high ' +
        formatCompact(athBase, {usd:true}) +
        (athEligible ? ' · higher than recorded ATH' : ' · no qualifying new high') +
        (athCooldown ? ' · cooldown active' : '') +
        (token.q ? ' · spike confirmation pending' : '')),
    '_Live market conditions may differ from the previous refresh; this is not a historical audit._',
  ];
  return parts.join('\n').slice(0, 1850);
}

// Coalesce overlapping refresh calls within one Node instance. Across
// separate serverless instances the pre-save reconciliation below reduces
// (but cannot eliminate) races without a transactional external database.
const inFlightDashboards = new Map();
export async function publishDashboard(client, store, options = {}) {
  const key = store.configChannelId + ':' + store.configMessageId;
  if (inFlightDashboards.has(key)) {
    return { ...(await inFlightDashboards.get(key)), coalesced: true };
  }
  const task = publishDashboardCore(client, store, options);
  inFlightDashboards.set(key, task);
  try { return await task; }
  finally { if (inFlightDashboards.get(key) === task) inFlightDashboards.delete(key); }
}

async function publishDashboardCore(client, store, { fetcher, now } = {}) {
  const tokens = store.config.tokens;
  const clock = typeof now === 'function' ? now() : new Date();
  const entries = await fetchAllPairs(tokens, fetcher);
  // Establish pool identity and check status before evaluating alert rules.
  captureMarketDiagnostics(entries, clock);
  // One state write instead of a separate edit for each alert family.
  await hydrateTokenSymbols(client, store, { entries, persist: false });
  const highs = await updateObservedHighs(client, store, entries, { now, persist: false });
  const rugs = await updateRugWatch(client, store, entries, { now, persist: false });
  const selloffs = await updateLargeSelloffs(client, store, entries, { now, persist: false });
  await saveRefreshState(client, store);
  const originalKeys = tokens.map(t => t.chain + ':' + t.address);
  const storedKeys = store.config.tokens.map(t => t.chain + ':' + t.address);
  if (originalKeys.join('|') !== storedKeys.join('|')) {
    // Avoid restoring deleted tokens or publishing a stale watchlist. The next
    // cron refresh will fetch the latest token selection.
    return { deferred: true, count: store.config.tokens.length, ...highs, ...rugs, ...selloffs };
  }
  const pages = createDashboardPages(entries, clock);
  const content = dashboardMessageContent(tokens.length);
  const channelId = store.config.dashboardChannelId;
  const previousIds = Array.isArray(store.config.dashboardMessageIds) && store.config.dashboardMessageIds.length
    ? store.config.dashboardMessageIds : (store.config.dashboardMessageId ? [store.config.dashboardMessageId] : []);
  const ids = [];
  let created = false;
  for (let i = 0; i < pages.length; i++) {
    const embeds = pages[i], oldId = previousIds[i];
    if (oldId) {
      const edited = await client.request('/channels/' + channelId + '/messages/' + oldId, {
        method: 'PATCH', body: { content, embeds, allowed_mentions: { parse: [] } }, allow404: true,
      });
      if (edited) { ids.push(oldId); continue; }
    }
    const posted = await client.request('/channels/' + channelId + '/messages', {
      method: 'POST', body: { content, embeds, allowed_mentions: { parse: [] } },
    });
    ids.push(posted.id);
    created = true;
  }
  const changed = ids.length !== previousIds.length || ids.some((id, i) => id !== previousIds[i]);
  if (changed) {
    store.config.dashboardMessageId = ids[0];
    if (ids.length > 1) store.config.dashboardMessageIds = ids;
    else delete store.config.dashboardMessageIds;
    await saveStore(client, store);
  }
  // Never delete old pages until the new identifiers have been persisted.
  for (const stale of previousIds.slice(pages.length)) {
    try { await client.request('/channels/' + channelId + '/messages/' + stale, { method: 'DELETE', allow404: true }); }
    catch (error) { console.warn('[tracker:pages] Could not remove old page:', error.message); }
  }
  return { created, updated: !created, count: tokens.length, messageId: ids[0], pages: ids.length, ...highs, ...rugs, ...selloffs };
}
