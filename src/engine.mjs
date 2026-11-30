import {createHmac,timingSafeEqual} from 'node:crypto';
import {parseRequest,Catalog} from './catalog.mjs';
import {MetadataSeed} from './seed.mjs';
import {selectFile,TorBoxError} from './torbox.mjs';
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
const RESULT_TTL_MS=10*60000;
const sharedParseRelease=memoizeParser(parseRelease,{maxEntries:40000,maxWeight:48*1024*1024});
const sharedParseCandidate=memoizeParser(parseTorrentTitle,{maxEntries:40000,maxWeight:32*1024*1024});

export class DirectEngine {
  // libraryIndex holds this account's own TorBox items. Hosted mode gives every
  // configuration its own, so one account's library never reaches another's results.
  constructor({index,libraryIndex=index,torbox,userData,signingKey,fetchImpl=fetch,tmdbKey,sources,onSearch}) {
    this.index=index;this.libraryIndex=libraryIndex;this.torbox=torbox;this.userData=userData;this.signingKey=signingKey;
    this.catalog=new Catalog(index,{fetchImpl,tmdbKey});
    this.seed=sources?.seed||new MetadataSeed(index,{fetchImpl});
    this.discovery=sources?.discovery||new HashDiscovery(index,{fetchImpl});
    this.cache=new BoundedCache({maxEntries:256,maxWeight:24*1024*1024});this.inflight=new Map();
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
      this.cache.set(key,value,{ttl:value.streams.length?RESULT_TTL_MS:5000,weight});
      return value;
    }).finally(()=>this.inflight.delete(key));
    this.inflight.set(key,pending);return bind(await pending);
  }
  async _search(request,publicBase) {
    const start=performance.now();
    const metadataPending=this.catalog.metadata(request);
    const seedPending=metadataPending.then(meta=>this.seed.candidates(request,meta));
    const discoveryPending=metadataPending.then(meta=>this.discovery.candidates(request,meta));
    const [metadata,seed,library,discovery]=await Promise.allSettled([metadataPending,seedPending,this.refreshLibrary(),discoveryPending]);
    if(metadata.status==='rejected')throw metadata.reason;
    const meta=metadata.value;
    request.anime||=meta.anime;
    const catalogMs=performance.now()-start;
    let then=performance.now();
    let rows=this.index.search(request.key,meta.title,-1,{titleFallback:this.libraryIndex===this.index});
    if(this.libraryIndex!==this.index)rows=[...new Map([...this.libraryIndex.search(request.key,meta.title,-1),...rows].map(row=>[row.hash,row])).values()];
    const candidates=new Map(rows.map(row=>[row.hash,row]));
    const titleWords=normalizeTitle(meta.title).split(' ');
    for(const item of this.libraryFiles||[]){
      if(!titleWords.every(word=>item.words.has(word)))continue;
      const prior=candidates.get(item.hash);
      candidates.set(item.hash,{...prior,hash:item.hash,title:item.title,size:item.size,source:'torbox-library-files',mediaMatched:prior?.mediaMatched||false});
    }
    rows=[...candidates.values()].filter(row=>{
      if(request.season===undefined||this.ownedHashes?.has(row.hash))return true;
      const parsed=this.parseCandidate(row.title);
      if(parsed.seasons?.length&&!parsed.seasons.includes(request.season))return false;
      if(parsed.seasons?.length&&parsed.episodes?.length&&!parsed.episodes.includes(request.episode))return false;
      return true;
    });
    if(!rows.length&&seed.status==='rejected'&&discovery.status==='rejected')throw seed.reason;
    const source=seed.status==='fulfilled'?seed.value.source:'existing-index';const indexMs=performance.now()-then;
    then=performance.now();const cached=await this.torbox.checkCached(rows.map(x=>x.hash));const torboxMs=performance.now()-then;
    const matched=[];
    const previousSeasons=Object.entries(meta.seasonEpisodes||{}).filter(([season])=>Number(season)<request.season);
    const absoluteEpisode=request.anime&&(request.season===1||previousSeasons.length===request.season-1)?previousSeasons.reduce((sum,[,count])=>sum+count,request.episode):undefined;
    for(const release of rows) {
      const item=cached.get(release.hash);if(!item)continue;
      const file=selectFile(item.files,{...request,title:meta.title,folderName:release.title,absoluteEpisode,airDate:meta.episodeAirDates?.[request.season+':'+request.episode],parse:this.parseTitle});if(!file)continue;
      const stream=parsedStream(release,item,file,request,this.parseTitle);
      stream.library=this.ownedHashes?.has(release.hash)||false;
      matched.push(stream);
    }
    const ranked=filterAndSort(matched,this.userData,meta,request);
    // Deduplicate the actual selected file, preserving distinct remuxes/editions.
    const seen=new Set();
    const unique=ranked.filter(s=>{const key=`${s.filename}:${s.size}`;if(seen.has(key))return false;seen.add(key);return true;});
    const series=request.type==='series'&&Number.isInteger(request.season)&&Number.isInteger(request.episode)?
      {id:meta.imdb||request.id,season:request.season,episode:request.episode,previousSeasonLast:meta.seasonEpisodes?.[request.season-1]}:null;
    const choices=unique.map(s=>{const p=s.parsedFile;return {hash:s._release.hash,estimatedMbps:s.estimatedMbps,overBudget:s.overBudget,audioRank:s.audioRank,library:s.library,
      parsedFile:{resolution:p.resolution,quality:p.quality,encode:p.encode,releaseGroup:p.releaseGroup,visualTags:p.visualTags,audioTags:p.audioTags,audioChannels:p.audioChannels,languages:p.languages}};});
    this.onSearch?.({request,metadata:meta,rows,cached,matched,ranked:unique});
    const streams=unique.map((s,i)=>{
      const rendered=compactCard(s);
      const profile=continuityProfile(choices[i]);
      // A stable group for Stremio's next-episode selection; unknown groups
      // only match within the same pack and identical technical profile.
      const family=continuityFamily(profile)||JSON.stringify([profile.hash,profile.resolution,profile.quality,profile.encode,profile.visual,profile.audio,profile.channels,profile.languages]);
      const bingeGroup=series?'torbox-direct|'+createHmac('sha256',this.signingKey).update(JSON.stringify([series.id,family])).digest('base64url'):undefined;
      const token=this.sign({h:s._release.hash,f:s._file.id,n:s._file.short_name||s._file.name,s:s._file.size,exp:Date.now()+24*3600000,...(series?{continuity:{id:series.id,season:series.season,episode:series.episode,profile}}:{})});
      return {...rendered,url:publicBase+'/play/'+token,behaviorHints:{filename:s.filename,videoSize:s.size,folderSize:s.folderSize,service:'torbox',cached:true,notWebReady:!/^.*\.mp4$/i.test(s.filename)||/hevc|h\.?265|av1/i.test(s.parsedFile.encode||'')||s.parsedFile.visualTags.some(t=>/DV|HDR/.test(t)),...(bingeGroup?{bingeGroup}:{})}};
    });
    const value={streams,choices,series,metrics:{totalMs:Math.round(performance.now()-start),catalogMs:Math.round(catalogMs),indexMs:Math.round(indexMs),torboxMs:Math.round(torboxMs),cache:source,hashIndex:discovery.status==='fulfilled'?discovery.value.source:'unavailable',candidates:rows.length,cached:cached.size,matched:matched.length,returned:streams.length}};
    return value;
  }
  async refreshLibrary() {
    if(this.libraryAt&&Date.now()-this.libraryAt<60000)return;
    if(this.libraryPending)return this.libraryPending;
    this.libraryPending=this.torbox.listOwned().then(items=>{
      this.ownedHashes=new Set(items.map(x=>x.hash?.toLowerCase()).filter(Boolean));
      this.libraryFiles=items.flatMap(item=>(item.files||[]).filter(file=>/\.(mkv|mp4|m4v|avi|webm|mov|m2ts|ts)$/i.test(file.name||'')&&!/(?:^|[ /\\._-])(sample|trailer|featurette)(?:[ /\\._-]|$)/i.test(file.name)).map(file=>{
        const title=(file.short_name||file.name).split(/[\\/]/).pop();
        return {hash:String(item.hash||'').toLowerCase(),title,size:item.size,words:new Set(normalizeTitle(title).split(' '))};
      })).filter(item=>/^[a-f0-9]{40}$/i.test(item.hash||''));
      this.libraryIndex.import(items.filter(x=>x.hash&&x.name).map(x=>({hash:x.hash,title:x.name,size:x.size})),'torbox-library');
      this.libraryAt=Date.now();
    }).finally(()=>this.libraryPending=null);
    return this.libraryPending;
  }
  async playback(token,options={}) {
    const p=this.verify(token);
    const target=await this.torbox.playback(p.h,{id:p.f,short_name:p.n,size:p.s},options);
    // Only a successful playback URL resolution updates continuity. It is not
    // proof of playback completion, and HEAD probes never call this method.
    const c=p.continuity;
    if(c&&typeof c.id==='string'&&Number.isInteger(c.season)&&Number.isInteger(c.episode)&&c.profile?.hash===p.h)
      this.history.set(c.id+':'+c.season+':'+c.episode,c.profile,{ttl:48*3600000,weight:512+JSON.stringify(c.profile).length*2});
    return target;
  }
}
