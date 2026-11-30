import {createHmac,timingSafeEqual} from 'node:crypto';
import {parseRequest,Catalog} from './catalog.mjs';
import {MetadataSeed} from './seed.mjs';
import {selectFile,TorBoxError,isPlayableOwned,videoHash} from './torbox.mjs';
import {parsedStream,filterAndSort,compactCard,recommendStream,continuityProfile,continuityFamily,parseRelease} from './format.mjs';
import {HashDiscovery,normalizeTitle} from './discovery.mjs';
import {BoundedCache,memoizeParser} from './cache.mjs';
import {parseTorrentTitle} from '@viren070/parse-torrent-title';

export function publicSources(index,{fetchImpl=fetch}={}){
  return {seed:new MetadataSeed(index,{fetchImpl}),discovery:new HashDiscovery(index,{fetchImpl})};
}

function bindResult(result,publicBase,userData,history){
  const {series,choices,streams,metrics}=result;
  const previous=series&&(history.get(series.id+':'+series.season+':'+(series.episode-1))||
    (series.episode===1&&series.previousSeasonLast?history.get(series.id+':'+(series.season-1)+':'+series.previousSeasonLast):null));
  const recommended=recommendStream(choices,userData,previous);
  const at=choices.indexOf(recommended);
  const order=at<0?[]:[at,...choices.map((_,i)=>i).filter(i=>i!==at)];
  return {metrics,streams:order.map(i=>{
    const stream=streams[i],parts=stream.name.split(' · ');
    if(i===at)parts.splice(1,0,'Recommended');
    return {...stream,name:parts.join(' · '),url:publicBase+'/play/'+stream.url.split('/play/')[1]};
  })};
}

// Cached availability changes slowly, and playback rechecks TorBox before every redirect.
const RESULT_TTL_MS=45000;
const PARTIAL_TTL_MS=5000;
const sharedParseRelease=memoizeParser(parseRelease,{maxEntries:40000,maxWeight:48*1024*1024});
const sharedParseCandidate=memoizeParser(parseTorrentTitle,{maxEntries:40000,maxWeight:32*1024*1024});

export class DirectEngine {
  // libraryIndex holds this account's own TorBox items. Hosted mode gives every
  // configuration its own, so one account's library never reaches another's results.
  constructor({index,libraryIndex=index,torbox,userData,signingKey,fetchImpl=fetch,tmdbKey,sources,onSearch,responseCacheWeight=24*1024*1024}) {
    this.index=index;this.libraryIndex=libraryIndex;this.torbox=torbox;this.userData=userData;this.signingKey=signingKey;
    this.catalog=new Catalog(index,{fetchImpl,tmdbKey});
    this.seed=sources?.seed||new MetadataSeed(index,{fetchImpl});
    this.discovery=sources?.discovery||new HashDiscovery(index,{fetchImpl});
    this.cache=new BoundedCache({maxEntries:256,maxWeight:responseCacheWeight});this.inflight=new Map();
    // Private, bounded, instance-local playback-selection hints; no persistent watch log.
    this.history=new BoundedCache({maxEntries:128,maxWeight:256*1024});
    // Release-name parses are pure and account-independent, so every engine shares them.
    this.parseTitle=sharedParseRelease;
    this.parseCandidate=sharedParseCandidate;
    this.onSearch=onSearch;
  }
  sign(payload) {
    const data=Buffer.from(JSON.stringify(payload)).toString('base64url');
    return data+'.'+createHmac('sha256',this.signingKey).update(data).digest('base64url');
  }
  verify(token) {
    const [data,signature,...rest]=token.split('.');
    if(!data||!signature||rest.length) throw new TorBoxError('INVALID_LINK','Invalid playback link',403);
    const expected=createHmac('sha256',this.signingKey).update(data).digest();
    const actual=Buffer.from(signature,'base64url');
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected)) throw new TorBoxError('INVALID_LINK','Invalid playback link',403);
    let payload;
    try{payload=JSON.parse(Buffer.from(data,'base64url'));}catch{throw new TorBoxError('INVALID_LINK','Invalid playback link',403);}
    if(payload.exp<Date.now()) throw new TorBoxError('EXPIRED_LINK','Reopen the stream list for a fresh link',410);
    return payload;
  }
  async search(type,id,publicBase) {
    const request=await this.catalog.resolve(parseRequest(type,id));const key=request.key;
    const bind=value=>bindResult(value,publicBase,this.userData,this.history);
    const previous=this.cache.get(key);
    if(previous)return bind({...previous,metrics:{...previous.metrics,totalMs:0,cache:'response'}});
    if(this.inflight.has(key))return bind(await this.inflight.get(key));
    const pending=this._search(request,publicBase).then(value=>{
      const weight=value.streams.reduce((sum,stream)=>sum+1024+2*((stream.url||'').length+(stream.name||'').length+(stream.description||'').length+(stream.behaviorHints.filename||'').length),512);
      this.cache.set(key,value,{ttl:value.metrics.partial?PARTIAL_TTL_MS:value.streams.length?RESULT_TTL_MS:5000,weight});
      return value;
    }).finally(()=>this.inflight.delete(key));
    this.inflight.set(key,pending);return bind(await pending);
  }
  async _search(request,publicBase) {
    const start=performance.now();
    const metadataPending=this.catalog.metadata(request);
    const seedPending=metadataPending.then(meta=>this.seed.candidates(request,meta));
    const discoveryPending=metadataPending.then(meta=>this.discovery.candidates(request,meta));
    const libraryPending=this.refreshLibrary();
    // Start availability checks for existing exact-index candidates while the
    // public sources are still refreshing. No extra calls for finished library
    // items, and no loss of coverage when the slower sources complete.
    const preflight=Promise.allSettled([metadataPending,libraryPending]).then(async ([metadata])=>{
      if(metadata.status!=='fulfilled')return {hashes:new Set(),items:new Map()};
      request.anime||=metadata.value.anime;
      const known=this.index.search(request.key,metadata.value.title,-1,{titleFallback:false});
      const hashes=new Set(known.filter(row=>!this.ownedItems?.has(row.hash)&&this.candidateMatches(row,request)).map(row=>row.hash));
      if(!hashes.size)return {hashes,items:new Map()};
      try{return {hashes,items:await this.torbox.checkCached([...hashes])};}
      catch(error){return {hashes,items:new Map(),error};}
    });
    const [metadata,seed,library,discovery]=await Promise.allSettled([metadataPending,seedPending,libraryPending,discoveryPending]);
    if(metadata.status==='rejected')throw metadata.reason;
    const meta=metadata.value;
    request.anime||=meta.anime;
    const catalogMs=performance.now()-start;
    let then=performance.now();
    let rows=this.index.search(request.key,meta.title,-1,{titleFallback:this.libraryIndex===this.index});
    if(this.libraryIndex!==this.index)rows=[...new Map([...this.libraryIndex.search(request.key,meta.title,-1).filter(row=>this.ownedHashes?.has(row.hash)),...rows].map(row=>[row.hash,row])).values()];
    else rows=rows.filter(row=>row.source!=='torbox-library'||this.ownedHashes?.has(row.hash)||row.mediaMatched!==undefined);
    const candidates=new Map(rows.map(row=>[row.hash,row]));
    const titleWords=normalizeTitle(meta.title).split(' ');
    for(const item of this.libraryFiles||[]){
      if(!titleWords.every(word=>item.words.has(word)))continue;
      const prior=candidates.get(item.hash);
      if(!prior?.mediaMatched)candidates.set(item.hash,{...prior,hash:item.hash,title:item.title,size:item.size,source:'torbox-library-files',mediaMatched:false});
    }
    rows=[...candidates.values()].filter(row=>this.candidateMatches(row,request));
    if(!rows.length&&seed.status==='rejected'&&discovery.status==='rejected')throw seed.reason;
    const source=seed.status==='fulfilled'?seed.value.source:'existing-index';const indexMs=performance.now()-then;
    then=performance.now();
    const owned=new Map(rows.filter(row=>this.ownedItems?.has(row.hash)).map(row=>[row.hash,this.ownedItems.get(row.hash)]));
    const initial=await preflight;
    const authFailed=error=>error?.status===401||['BAD_TOKEN','AUTH_ERROR','NO_AUTH'].includes(error?.code);
    if(authFailed(initial.error))throw initial.error;
    let cached=initial.items,cacheFailed=Boolean(initial.error)||cached.complete===false;
    let cacheError=initial.error;
    const unchecked=rows.filter(row=>!owned.has(row.hash)&&!initial.hashes.has(row.hash)).map(row=>row.hash);
    if(unchecked.length){
      try{
        const extra=await this.torbox.checkCached(unchecked);
        cacheFailed||=extra.complete===false;
        for(const [hash,item] of extra)cached.set(hash,item);
        // A successful second batch does not erase a failed first batch.
      }catch(error){if(authFailed(error))throw error;cacheFailed=true;cacheError=error;}
    }
    if(cacheError&&!owned.size&&!cached.size)throw cacheError;
    const partial=cacheFailed||[seed,library,discovery].some(result=>result.status==='rejected'||result.value?.complete===false);
    for(const [hash,item] of owned)cached.set(hash,item);
    const torboxMs=performance.now()-then;
    const matched=[];
    const previousSeasons=Object.entries(meta.seasonEpisodes||{}).filter(([season])=>Number(season)<request.season);
    const absoluteEpisode=request.anime&&(request.season===1||previousSeasons.length===request.season-1)?previousSeasons.reduce((sum,[,count])=>sum+count,request.episode):undefined;
    for(const release of rows) {
      const item=cached.get(release.hash);if(!item)continue;
      const file=selectFile(item.files,{...request,title:meta.title,aliases:meta.aliases,year:meta.year,folderName:release.title,absoluteEpisode,airDate:meta.episodeAirDates?.[request.season+':'+request.episode],parse:this.parseTitle});if(!file)continue;
      const stream=parsedStream(release,item,file,request,this.parseTitle);
      stream.library=owned.has(release.hash);
      matched.push(stream);
    }
    const ranked=filterAndSort(matched,this.userData,meta,request);
    // Deduplicate the actual selected file, preserving distinct remuxes/editions.
    const seen=new Map(),copies=new Map();
    const unique=ranked.filter(s=>{
      const hash=videoHash(s._file);
      // OpenSubtitles hashes are not cryptographic. Combine with size and
      // technical profile before collapsing copies; otherwise keep both.
      const key=hash?JSON.stringify(['video',hash,s.size,s.filename.normalize('NFC').toLowerCase(),[...(s.parsedFile.editions||[])].sort(),{...continuityProfile(s),hash:undefined}]):`${s._release.hash}:${s._file.id}`;
      if(seen.has(key)){
        const primary=seen.get(key);
        // Retain only byte-size and video-hash matched copies for pre-redirect recovery.
        if(hash&&primary._release.hash!==s._release.hash){const list=copies.get(primary)||[];if(list.length<2&&!list.some(x=>x._release.hash===s._release.hash)){list.push(s);copies.set(primary,list);}}
        return false;
      }
      seen.set(key,s);return true;
    });
    const series=request.type==='series'&&Number.isInteger(request.season)&&Number.isInteger(request.episode)?
      {id:meta.imdb||request.id,season:request.season,episode:request.episode,previousSeasonLast:meta.seasonEpisodes?.[request.season-1]}:null;
    const choices=unique.map(s=>{const p=s.parsedFile;return {hash:s._release.hash,filename:s.filename,estimatedMbps:s.estimatedMbps,overBudget:s.overBudget,audioRank:s.audioRank,library:s.library,
      parsedFile:{resolution:p.resolution,quality:p.quality,encode:p.encode,releaseGroup:p.releaseGroup,visualTags:p.visualTags,audioTags:p.audioTags,audioChannels:p.audioChannels,languages:p.languages}};});
    this.onSearch?.({request,metadata:meta,rows,cached,matched,ranked:unique});
    const streams=unique.map((s,i)=>{
      const rendered=compactCard(s);
      const profile=continuityProfile(choices[i]);
      // A stable group for Stremio's next-episode selection; unknown groups
      // only match within the same pack and identical technical profile.
      const family=continuityFamily(profile)||JSON.stringify([profile.hash,profile.resolution,profile.quality,profile.encode,profile.visual,profile.audio,profile.channels,profile.languages]);
      const bingeGroup=series?'torbox-direct|'+createHmac('sha256',this.signingKey).update(JSON.stringify([series.id,family])).digest('base64url'):undefined;
      const identity=entry=>({h:entry._release.hash,f:entry._file.id,n:entry._file.short_name||entry._file.name,p:entry._file.name,...(videoHash(entry._file)?{v:videoHash(entry._file)}:{}),s:entry._file.size});
      const alternatives=(copies.get(s)||[]).map(identity);
      const token=this.sign({...identity(s),...(alternatives.length?{alternatives}:{}),exp:Date.now()+24*3600000,...(series?{continuity:{id:series.id,season:series.season,episode:series.episode,profile}}:{})});
      return {...rendered,url:publicBase+'/play/'+token,behaviorHints:{filename:s.filename,videoSize:s.size,...(videoHash(s._file)?{videoHash:videoHash(s._file)}:{}),folderSize:s.folderSize,service:'torbox',cached:true,notWebReady:!/^.*\.mp4$/i.test(s.filename)||/hevc|h\.?265|av1/i.test(s.parsedFile.encode||'')||s.parsedFile.visualTags.some(t=>/DV|HDR/.test(t)),...(bingeGroup?{bingeGroup}:{})}};
    });
    const value={streams,choices,series,metrics:{totalMs:Math.round(performance.now()-start),catalogMs:Math.round(catalogMs),indexMs:Math.round(indexMs),torboxMs:Math.round(torboxMs),cache:source,hashIndex:discovery.status==='fulfilled'?discovery.value.source:'unavailable',partial,candidates:rows.length,cached:cached.size,matched:matched.length,returned:streams.length}};
    return value;
  }
  candidateMatches(row,request){
    if(request.season===undefined||this.ownedHashes?.has(row.hash))return true;
    const parsed=this.parseCandidate(row.title);
    if(parsed.seasons?.length&&!parsed.seasons.includes(request.season))return false;
    if(parsed.seasons?.length&&parsed.episodes?.length&&!parsed.episodes.includes(request.episode))return false;
    return true;
  }
  async refreshLibrary() {
    if(this.libraryAt&&Date.now()-this.libraryAt<60000)return;
    if(this.libraryPending)return this.libraryPending;
    this.libraryPending=this.torbox.listOwned().then(items=>{
      items=items.filter(x=>/^[a-f0-9]{40}$/i.test(x.hash||''));
      this.ownedItems=new Map(items.filter(isPlayableOwned).map(x=>[x.hash.toLowerCase(),x]));
      // Incomplete account entries remain discovery candidates, but only
      // finished files bypass the public cache check.
      this.ownedHashes=new Set(items.map(x=>x.hash.toLowerCase()));
      this.libraryFiles=items.flatMap(item=>(item.files||[]).filter(file=>/\.(mkv|mp4|m4v|avi|webm|mov|m2ts|ts)$/i.test(file.name||'')&&!/(?:^|[ /\\._-])(sample|trailer|featurette)(?:[ /\\._-]|$)/i.test(file.name)).map(file=>{
        const title=(file.short_name||file.name).split(/[\\/]/).pop();
        return {hash:String(item.hash||'').toLowerCase(),title,size:item.size,words:new Set(normalizeTitle(title).split(' '))};
      })).filter(item=>/^[a-f0-9]{40}$/i.test(item.hash||''));
      const libraryRows=items.filter(x=>x.hash&&x.name).map(x=>({hash:x.hash,title:x.name,size:x.size}));
      if(this.libraryIndex!==this.index)this.libraryIndex.replaceSource(libraryRows,'torbox-library');
      else this.libraryIndex.import(libraryRows,'torbox-library');
      this.libraryAt=Date.now();
    }).finally(()=>this.libraryPending=null);
    return this.libraryPending;
  }
  probePlayback(token,options={}) {
    const p=this.verify(token);
    const entries=[p,...(Array.isArray(p.alternatives)?p.alternatives.slice(0,2):[])];
    for(const entry of entries){
      const target=this.torbox.cachedPlayback?.(entry.h,{id:entry.f,short_name:entry.n,name:entry.p,size:entry.s,opensubtitles_hash:entry.v},options);
      if(target)return target;
    }
    return null;
  }
  async playback(token,options={}) {
    const p=this.verify(token);
    const resolve=entry=>this.torbox.playback(entry.h,{id:entry.f,short_name:entry.n,name:entry.p,size:entry.s,opensubtitles_hash:entry.v},options);
    let target,used=p;
    try{target=await resolve(p);}
    catch(error){
      // Never switch to a different edition or encoding, or retry account-wide
      // failures. Only use signed copies of the same identified video.
      const recoverable=e=>['NO_LONGER_CACHED','DOWNLOAD_NOT_CACHED','FILE_NOT_FOUND','ITEM_NOT_FOUND','LINK_OFFLINE','NOT_READY','TORBOX_ITEM_MISMATCH'].includes(e?.code);
      if(!recoverable(error)||!p.v||!Array.isArray(p.alternatives))throw error;
      for(const entry of p.alternatives.slice(0,2)){
        if(entry.v!==p.v||entry.s!==p.s||entry.h===p.h)continue;
        try{target=await resolve(entry);used=entry;break;}
        catch(next){if(!recoverable(next))throw next;}
      }
      if(!target)throw error;
    }
    // Only a successful playback URL resolution updates continuity. It is not
    // proof of playback completion, and HEAD probes never call this method.
    const c=p.continuity;
    if(c&&typeof c.id==='string'&&Number.isInteger(c.season)&&Number.isInteger(c.episode)&&c.profile?.hash===p.h)
      this.history.set(c.id+':'+c.season+':'+c.episode,{...c.profile,hash:used.h},{ttl:48*3600000,weight:512+JSON.stringify(c.profile).length*2});
    return used===p?target:{...target,failover:true};
  }
}
