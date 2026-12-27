import {parseTorrentTitle} from '@viren070/parse-torrent-title';
import {isIP} from 'node:net';
import {BoundedCache} from './cache.mjs';
import {normaliseTitle} from '../vendor/aiostreams-parser.mjs';
const HASH = /^[a-f0-9]{40}$/i;
// A torrent's file list never changes, so it is shared across accounts and kept for
// a day. Availability is still asked of TorBox on every uncached search; only the
// (often multi-megabyte) file listings are skipped for torrents seen before.
const torrentFiles=new BoundedCache({maxEntries:20000,maxWeight:64*1024*1024});
const FILE_LIST_TTL_MS=24*3600000;
const fileListWeight=item=>512+(item.files||[]).reduce((sum,file)=>sum+256+2*((file.name||'').length+(file.short_name||'').length),0);

// Only a trusted host adapter may supply forwarded IPs. Do not send local addresses.
export function viewerIp(value) {
  let ip=typeof value==='string'?value.trim():'';
  if(ip.startsWith('::ffff:'))ip=ip.slice(7);
  if(!isIP(ip)||/^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|100\.(6[4-9]|[789]\d|1[01]\d|12[0-7])\.|::1$|::$|f[cd]|fe[89ab])/i.test(ip))return undefined;
  return ip;
}
export function requestViewerIp(req) {
  return viewerIp(process.env.VERCEL==='1' ? String(req.headers['x-vercel-forwarded-for']||req.headers['x-real-ip']||'').trim() : req.socket?.remoteAddress);
}
const ready=item=>item?.download_finished!==false&&item?.download_present!==false;
export const isPlayableOwned=item=>Boolean(item&&ready(item)&&Array.isArray(item.files)&&item.files.length);
export function videoHash(file) {
  const hash=String(file?.opensubtitles_hash||'').toLowerCase();
  return /^[0-9a-f]{16}$/.test(hash)&&hash!=='0000000000000000'?hash:undefined;
}
// Public file lists contain immutable file metadata only, never account fields.
function publicFileList(hash,item) {
  const files=item.files.map((f,index)=>({f,index})).filter(({f})=>f&&Number.isSafeInteger(Number(f.size))&&Number(f.size)>0&&(typeof f.name==='string'||typeof f.short_name==='string')).map(({f,index})=>({
    // The cache API need not expose account file IDs; this index is only a local hint.
    id:Number.isInteger(f.id)?f.id:index,name:typeof f.name==='string'?f.name:f.short_name,
    ...(typeof f.short_name==='string'?{short_name:f.short_name}:{}),size:Number(f.size),
    ...(videoHash(f)?{opensubtitles_hash:videoHash(f)}:{})
  }));
  return {hash,size:Number(item.size)||0,files};
}
const normalizeName=value=>String(value||'').normalize('NFC').replace(/\\/g,'/').toLowerCase();
function matchingFile(item,chosen) {
  const files=(item.files||[]).filter(f=>Number.isInteger(f.id)&&Number(f.size)===Number(chosen.size));
  const hash=videoHash(chosen);
  // IDs can differ between checkcached and mylist; only content/name evidence
  // may resolve that ambiguity. A contradictory known hash is never accepted.
  const eligible=files.filter(f=>!hash||!videoHash(f)||videoHash(f)===hash);
  const sameHash=hash?eligible.filter(f=>videoHash(f)===hash):[];
  const full=normalizeName(chosen.name);
  if(full.includes('/')){
    const exact=eligible.filter(f=>normalizeName(f.name)===full);
    if(exact.length===1)return exact[0];
    if(exact.length>1)return undefined;
  }
  if(sameHash.length===1)return sameHash[0];
  const names=[chosen.short_name,chosen.name].filter(Boolean).map(normalizeName);
  const basename=n=>n.split('/').pop();
  const same=eligible.filter(f=>[f.short_name,f.name].filter(Boolean).map(normalizeName).some(n=>names.some(m=>basename(n)===basename(m))));
  return same.length===1?same[0]:undefined;
}
const authCodes=new Set(['BAD_TOKEN','AUTH_ERROR','NO_AUTH','OAUTH_VERIFICATION_ERROR']);
const recoverCodes=new Set(['ITEM_NOT_FOUND','FILE_NOT_FOUND','TORBOX_ITEM_MISMATCH','LINK_OFFLINE']);
const suppressCodes=new Set(['NO_LONGER_CACHED','DOWNLOAD_NOT_CACHED','FILE_NOT_FOUND','TORBOX_ITEM_MISMATCH','ITEM_NOT_FOUND','LINK_OFFLINE','NOT_READY']);
function retrySeconds(value,now=Date.now()){
  if(value==null||String(value).trim()==='')return 60;
  const raw=String(value).trim();
  const seconds=/^\d+$/.test(raw)?Number(raw):(Date.parse(raw)-now)/1000;
  return Number.isFinite(seconds)?Math.min(86400,Math.max(1,Math.ceil(seconds))):60;
}
export class TorBoxError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function validatePlaybackUrl(link){
  let url;
  try { url = new URL(link); } catch { throw new TorBoxError('BAD_PLAYBACK_LINK', 'TorBox returned an invalid playback link'); }
  // TorBox Hyperdrive uses multiple official CDN domains, not just .st.
  // https://support.torbox.app/en/articles/12667085-torbox-is-being-blocked-by-my-anti-virus-software
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !/(^|\.)tb-cdn\.(app|cx|io|pw|sh|st|to|earth)$/.test(url.hostname)) throw new TorBoxError('BAD_PLAYBACK_LINK', 'TorBox returned an unexpected playback host');
  return url;
}

export class TorBox {
  constructor({ apiKey, fetchImpl = fetch, baseUrl = 'https://api.torbox.app/v1/api' }) {
    if (!apiKey) throw new Error('A TorBox API key is required');
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.baseUrl = baseUrl;
    this.owned = null;
    this.ownedAt = 0;
    this.inflight = new Map();
    this.availability=new BoundedCache({maxEntries:2048,maxWeight:3*1024*1024});
    this.negativeAvailability=new BoundedCache({maxEntries:8192,maxWeight:512*1024});
    this.availabilityPending=new Map();
    this.playLinks=new BoundedCache({maxEntries:128,maxWeight:512*1024});
    this.playFailures=new BoundedCache({maxEntries:128,maxWeight:64*1024});
    this.playPending=new Map();
    this.ownedPending=new Map();
    this.cooldowns=new BoundedCache({maxEntries:32,maxWeight:32});
  }

  async request(path, { method = 'GET', body, query = {}, timeoutMs = 30000 } = {}) {
    const endpoint=method+' '+path;
    const until=this.cooldowns.get(endpoint);
    const limited=seconds=>Object.assign(new TorBoxError('RATE_LIMIT_EXCEEDED','TorBox is rate limiting this endpoint',429),{retryAfter:seconds});
    if(until&&until>Date.now())throw limited(Math.max(1,Math.ceil((until-Date.now())/1000)));
    const rateLimited=response=>{
      const seconds=retrySeconds(response.headers.get('retry-after'));
      this.cooldowns.set(endpoint,Date.now()+seconds*1000,{ttl:seconds*1000});
      return limited(seconds);
    };
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    let response;
    try {
      response = await this.fetch(url, {
        method,
        headers: { Authorization: `Bearer ${this.apiKey}`, 'User-Agent': 'TorBoxDirect/0.6', ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new TorBoxError('TORBOX_UNREACHABLE', 'TorBox could not be reached');
    }
    if(response.status===429){try{await response.body?.cancel();}catch{}throw rateLimited(response);}
    let data;
    try { data = await response.json(); } catch {
      if(response.status===401)throw new TorBoxError('AUTH_ERROR','TorBox denied authentication',401);
      throw new TorBoxError('TORBOX_INVALID_RESPONSE', 'TorBox returned a non-JSON response', 502);
    }
    if (!response.ok || data?.success !== true) {
      const code = typeof data?.error === 'string' && /^[A-Z0-9_]+$/.test(data.error) ? data.error : response.status===429?'RATE_LIMIT_EXCEEDED':'TORBOX_ERROR';
      if(code==='RATE_LIMIT_EXCEEDED')throw rateLimited(response);
      const status=authCodes.has(code)||response.status===401?401:response.status===403?403:response.status===404?404:502;
      throw new TorBoxError(code, `TorBox rejected the request (${code})`, status);
    }
    return data.data;
  }

  async account() { return this.request('/user/me', { query: { settings: false } }); }

  async checkCached(hashes,{fresh=false}={}) {
    hashes = [...new Set(hashes.map(h => String(h).toLowerCase()))];
    if (hashes.some(h => !HASH.test(h))) throw new TorBoxError('BAD_HASH', 'Invalid torrent hash', 400);
    // Overlapping searches wait once per request batch, not once per hash.
    // Only read the subset requested by this caller, including partial failures.
    const found=new Map(),missing=[],waiting=new Map();
    let succeeded=0,failure;
    for(const hash of hashes){
      const hit=fresh?undefined:this.availability.get(hash)??this.negativeAvailability.get(hash);
      if(hit!==undefined){if(hit)found.set(hash,hit);succeeded++;continue;}
      const pending=fresh?undefined:this.availabilityPending.get(hash);
      if(!pending){missing.push(hash);continue;}
      if(!waiting.has(pending))waiting.set(pending,[]);
      waiting.get(pending).push(hash);
    }
    if(missing.length){
      const batch=this._requestCached(missing).then(result=>{
        for(const hash of result.checked){
          const item=result.found.get(hash);
          if(item){
            this.availability.set(hash,item,{ttl:45000,weight:fileListWeight(item)});
            this.negativeAvailability.delete(hash);
          }else{
            this.availability.delete(hash);
            this.negativeAvailability.set(hash,null,{ttl:8000,weight:64});
          }
        }
        return result;
      }).finally(()=>{
        if(!fresh)for(const hash of missing)this.availabilityPending.delete(hash);
      });
      if(!fresh)for(const hash of missing)this.availabilityPending.set(hash,batch);
      waiting.set(batch,missing);
    }
    const results=await Promise.allSettled(waiting.keys());
    let index=0;
    for(const subset of waiting.values()){
      const result=results[index++];
      if(result.status==='rejected'){
        if(authCodes.has(result.reason.code)||result.reason.status===401)throw result.reason;
        failure=result.reason;
        continue;
      }
      const batch=result.value;
      for(const hash of subset){
        if(!batch.checked.has(hash)){
          failure=batch.failures.get(hash)||new TorBoxError('CACHE_CHECK_INCOMPLETE','TorBox did not check this release',503);
          continue;
        }
        succeeded++;
        const item=batch.found.get(hash);
        if(item)found.set(hash,item);
      }
    }
    if(failure&&!succeeded)throw failure;
    found.complete=!failure;
    return found;
  }

  async _requestCached(hashes) {
    const found = new Map();
    const checked=new Set(),failures=new Map();
    // TorBox's POST endpoint supports large hash arrays. Batch size is a
    // transport boundary, never a candidate cap; every hash is checked.
    const batchSize=4096;
    const chunks=[];
    const knownFiles=new Map();
    for(const hash of hashes){const files=torrentFiles.get(hash);if(files)knownFiles.set(hash,files);}
    const known=hashes.filter(hash=>knownFiles.has(hash)),unknown=hashes.filter(hash=>!knownFiles.has(hash));
    for(const [group,listFiles] of [[unknown,true],[known,false]])
      for(let offset=0;offset<group.length;offset+=batchSize)chunks.push({hashes:group.slice(offset,offset+batchSize),listFiles});
    let succeeded=0,failure;
    for(let offset=0;offset<chunks.length;offset+=2){
      const results=await Promise.allSettled(chunks.slice(offset,offset+2).map(async({hashes:chunk,listFiles})=>({chunk,listFiles,data:await this.request('/torrents/checkcached',{method:'POST',body:{hashes:chunk},query:{format:'object',list_files:listFiles},timeoutMs:12000})})));
      for(let i=0;i<results.length;i++){
        const result=results[i],batch=chunks[offset+i];
        if(result.status==='rejected'){
          if(authCodes.has(result.reason.code)||result.reason.status===401)throw result.reason;
          failure=result.reason;for(const hash of batch.hashes)failures.set(hash,failure);continue;
        }
        const {chunk,listFiles,data}=result.value;
        if(!data||typeof data!=='object'||Array.isArray(data)){failure=new TorBoxError('TORBOX_INVALID_RESPONSE','Invalid cache response');for(const hash of chunk)failures.set(hash,failure);continue;}
        succeeded++;for(const hash of chunk)checked.add(hash);
        const requested=new Set(chunk);
        for (const [key, item] of Object.entries(data || {})) {
          const hash = String(item?.hash || key).toLowerCase();
          if (!requested.has(hash) || !item || typeof item !== 'object') continue;
          if (listFiles) {
            if (Array.isArray(item.files) && item.files.length) {const slim=publicFileList(hash,item);if(slim.files.length){found.set(hash,slim);torrentFiles.set(hash,slim,{ttl:FILE_LIST_TTL_MS,weight:fileListWeight(slim)});}}
          } else {
            const listed=knownFiles.get(hash);if(listed)found.set(hash,listed);
          }
        }
      }
    }
    if(failure&&!succeeded)throw failure;
    return {found,checked,failures};
  }

  async listOwned({ fresh = false } = {}) {
    if (!fresh && this.owned && Date.now() - this.ownedAt < 60000) return this.owned;
    const pending=this.ownedPending.get(fresh);
    if(pending)return pending;
    const load=this._listOwned(fresh).finally(()=>this.ownedPending.delete(fresh));
    this.ownedPending.set(fresh,load);return load;
  }
  async _listOwned(fresh) {
    const items = [],seen=new Set();
    for (let offset = 0; offset < 20000; offset += 1000) {
      const page = await this.request('/torrents/mylist', { query: { limit: 1000, offset, bypass_cache: fresh } });
      if (!Array.isArray(page)) throw new TorBoxError('TORBOX_INVALID_LIST', 'TorBox returned an invalid account list');
      const before=items.length;
      for(const item of page){if(seen.has(item.id))continue;seen.add(item.id);items.push(item);}
      if (page.length < 1000) break;
      if(offset===19000)throw new TorBoxError('LIBRARY_LIMIT','Account library exceeds safe pagination limit',503);
      if(items.length===before)throw new TorBoxError('TORBOX_INVALID_LIST','TorBox repeated an account page');
    }
    this.owned = items;
    this.ownedAt = Date.now();
    return items;
  }

  async ensureOwned(hash,{fresh=false}={}) {
    if (!HASH.test(hash)) throw new TorBoxError('BAD_HASH', 'Invalid torrent hash', 400);
    hash = hash.toLowerCase();
    if (this.inflight.has(hash)) return this.inflight.get(hash);
    const pending = this._ensureOwned(hash,fresh).finally(() => this.inflight.delete(hash));
    this.inflight.set(hash, pending);
    return pending;
  }

  async _ensureOwned(hash,fresh=false) {
    // Owned, finished files do not depend on global cache membership.
    const existing = (await this.listOwned({fresh})).find(t => t.hash?.toLowerCase() === hash);
    if (existing) return existing;
    // Only new attachments must pass a fresh global cache check.
    if (!(await this.checkCached([hash],{fresh:true})).has(hash)) throw new TorBoxError('NO_LONGER_CACHED', 'This release is no longer cached on TorBox', 409);
    const form = new FormData();
    form.set('magnet', `magnet:?xt=urn:btih:${hash}`);
    form.set('add_only_if_cached', 'true');
    form.set('seed', '3');
    form.set('allow_zip', 'false');
    let result;
    try {result = await this.request('/torrents/createtorrent', { method: 'POST', body: form });}
    catch(error){
      if(error.code!=='DUPLICATE_ITEM')throw error;
      const appeared=(await this.listOwned({fresh:true})).find(t=>t.hash?.toLowerCase()===hash);
      if(!appeared)throw error;
      return appeared;
    }
    const id = result?.torrent_id;
    if (!Number.isInteger(id)) throw new TorBoxError('TORBOX_INVALID_ITEM', 'TorBox did not return an account item ID');
    const item = await this.getOwned(id,hash);
    if (item?.hash?.toLowerCase() !== hash) throw new TorBoxError('TORBOX_ITEM_MISMATCH', 'TorBox returned a different account item');
    this.owned = null;
    return item;
  }

  async getOwned(id,hash) {
    const data=await this.request('/torrents/mylist',{query:{id,bypass_cache:true},timeoutMs:5000});
    const item=Array.isArray(data)?data.find(t=>t.id===id):data;
    if(!item)throw new TorBoxError('ITEM_NOT_FOUND','Account item no longer exists',404);
    if(item.id!==id||item.hash?.toLowerCase()!==hash)throw new TorBoxError('TORBOX_ITEM_MISMATCH','TorBox returned a different account item');
    return item;
  }
  playbackKey(hash,chosenFile,clientIp) {
    return JSON.stringify([String(hash).toLowerCase(),chosenFile.id,chosenFile.name||'',chosenFile.short_name||'',chosenFile.size,videoHash(chosenFile)||'',viewerIp(clientIp)||'']);
  }
  cachedPlayback(hash,chosenFile,{clientIp}={}) {
    return this.playLinks.get(this.playbackKey(hash,chosenFile,clientIp))||null;
  }
  async playback(hash,chosenFile,{clientIp}={}) {
    hash=String(hash).toLowerCase();
    if(!HASH.test(hash))throw new TorBoxError('BAD_HASH','Invalid torrent hash',400);
    const ip=viewerIp(clientIp);
    const key=this.playbackKey(hash,chosenFile,ip);
    const cached=this.playLinks.get(key);if(cached)return cached;
    const failure=this.playFailures.get(key);if(failure)throw new TorBoxError(failure.code,failure.message,failure.status);
    const pending=this.playPending.get(key);if(pending)return pending;
    const task=this._playback(hash,chosenFile,ip).then(target=>{
      this.playLinks.set(key,target,{ttl:15000,weight:512+target.url.length*2});
      return target;
    }).catch(error=>{
      if(suppressCodes.has(error.code))this.playFailures.set(key,{code:error.code,message:error.message,status:error.status},{ttl:3000,weight:256});
      throw error;
    }).finally(()=>this.playPending.delete(key));
    this.playPending.set(key,task);return task;
  }
  async _playback(hash,chosenFile,ip) {
    for(let attempt=0;attempt<2;attempt++){
      try{
        let item=await this.ensureOwned(hash,{fresh:attempt>0});
        let file=matchingFile(item,chosenFile);
        if(!ready(item)||!file){
          // A newly added cached torrent can take a moment to be attached to the account.
          for(let poll=0;poll<3;poll++){
            if(poll)await new Promise(resolve=>setTimeout(resolve,250*poll));
            item=await this.getOwned(item.id,hash);file=matchingFile(item,chosenFile);
            if(ready(item)&&file)break;
          }
        }
        if(!ready(item))throw new TorBoxError('NOT_READY','TorBox is still preparing this cached file',503);
        if(!file)throw new TorBoxError('FILE_NOT_FOUND','The selected file is no longer in this TorBox item',409);
        return await this._playLink(item,file,ip);
      }catch(error){
        if(attempt||!recoverCodes.has(error.code))throw error;
        this.owned=null;
      }
    }
  }
  async _playLink(item,file,ip) {
    const link = await this.request('/torrents/requestdl', { query: { token: this.apiKey, torrent_id: item.id, file_id: file.id, zip_link:false, redirect: false, ...(ip?{user_ip:ip}:{}) },timeoutMs:10000 });
    const url=validatePlaybackUrl(link);
    return { url: url.href, torrentId: item.id, fileId: file.id, ...(videoHash(file)?{videoHash:videoHash(file)}:{}) };
  }
}

export function selectFile(files, { season, episode, title, aliases=[], year, anime, absoluteEpisode, airDate, folderName,parse=parseTorrentTitle,warmNext=false } = {}) {
  const videos = files.filter(f => Number.isInteger(f.id) && /\.(mkv|mp4|m4v|avi|webm|mov|m2ts|ts)$/i.test(f.name || f.short_name || '') && !/(?:^|[ /\\._-])(sample|trailer|featurette)(?:[ /\\._-]|$)/i.test(f.name || f.short_name || ''));
  if (season !== undefined && episode !== undefined) {
    let folder,warmed=false;
    const score=f=>{
      const name=(f.short_name||f.name||'').split(/[\\/]/).pop();
      // A release folder may describe a whole pack or a different episode.
      // Explicit information in the actual filename wins.
      const explicit=[...name.matchAll(/S(\d{1,2})E(\d{1,3})(?!\d)/gi)];
      if(explicit.length){
        const first=explicit[0];
        if(Number(first[1])!==season)return 0;
        if(Number(first[2])!==episode){
          // Keep at most one adjacent episode warm in the engine's parser cache.
          if(warmNext&&!warmed&&Number(first[2])===episode+1){parse(name);warmed=true;}
          return 0;
        }
        // A combined video starts at its first episode. Do not start E02
        // from the beginning of an E01-E02 video without chapter offsets.
        const combined=explicit.length>1||parse(name).episodes?.length>1||/S\d{1,2}E\d{1,3}(?:[._ -]*E\d{1,3}|[._ ]*-[._ ]*E?\d{1,3})(?!\d|p\b)/i.test(name);
        return combined?60:100;
      }
      const alternate=name.match(/(?:^|[^\d])(\d{1,2})x(\d{2,3})(?!\d)/i);
      if(alternate){
        if(Number(alternate[1])!==season||Number(alternate[2])!==episode)return 0;
        const suffix=name.slice(alternate.index+alternate[0].length);
        return parse(name).episodes?.length>1||/^[._ ]*-[._ ]*(?:\d{1,2}x)?\d{2,3}(?!\d|p\b)/i.test(suffix)?60:100;
      }
      const date=name.match(/(?:^|\D)((?:19|20)\d{2})[._ -](\d{2})[._ -](\d{2})(?!\d)/);
      if(date&&airDate)return date.slice(1).join('-')===airDate?95:0;
      const parsed=parse(name);
      if(parsed.seasons?.length){
        if(!parsed.seasons.includes(season))return 0;
        return parsed.episodes?.[0]===episode?(parsed.episodes.length===1?90:60):0;
      }
      folder??=parse(folderName||'');
      if(folder.seasons?.length&&!folder.seasons.includes(season))return 0;
      if(parsed.episodes?.length===1){
        if(folder.seasons?.length===1&&parsed.episodes[0]===episode)return 80;
        if(anime&&Number.isInteger(absoluteEpisode)&&parsed.episodes[0]===absoluteEpisode)return 75;
      }
      // A single video with a verified episode-labelled release may have an opaque filename.
      if(videos.length===1&&folder.seasons?.length===1&&folder.seasons[0]===season&&folder.episodes?.length===1&&folder.episodes[0]===episode&&!parsed.episodes?.length)return 40;
      return 0;
    };
    let best=null,bestScore=0;
    for(const file of videos){
      const rank=score(file);
      if(rank>bestScore||(rank&&rank===bestScore&&Number(file.size)>Number(best.size))){
        best=file;bestScore=rank;
      }
    }
    return best;
  }
  if(videos.length>1&&title){
    const titles=new Set([title,...aliases].filter(Boolean).map(normaliseTitle));
    const specific=videos.map(file=>({file,parsed:parse((file.short_name||file.name||'').split(/[\\/]/).pop())})).filter(x=>titles.has(normaliseTitle(x.parsed.title||'')));
    const exactYear=year?specific.filter(x=>Number(x.parsed.year)===Number(year)):[];
    const undated=specific.filter(x=>!x.parsed.year);
    const suitable=year?(exactYear.length?exactYear:undated):specific;
    return suitable.sort((a,b)=>b.file.size-a.file.size)[0]?.file||null;
  }
  return videos.sort((a,b)=>b.size-a.size)[0]||null;
}
