import {parseFile,sortNative,normaliseTitle} from '../vendor/aiostreams-parser.mjs';
import {createFormatter} from '../vendor/aiostreams-formatter.mjs';


export function parseRelease(value){
  const parsed=parseFile(value);
  // A title (Shang-Chi) or a Cyrillic release-group name does not identify the
  // audio language. Parse language labels from the attributes after the title.
  let attributes=String(value);
  if(parsed.title){
    const words=parsed.title.match(/[\p{L}\p{N}&]+/gu)||[];
    const pattern=words.map(word=>/^(?:and|&)$/i.test(word)?'(?:and|&)':word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('[\\s._:-]+');
    if(pattern)attributes=attributes.replace(new RegExp(pattern,'iu'),' ');
  }
  if(parsed.releaseGroup)attributes=attributes.replace(parsed.releaseGroup,' ');
  attributes=attributes.replace(/[^\p{Script=Latin}\p{N}\p{P}\p{Z}]/gu,' ');
  // Subtitle language markers are not audio evidence. Conservatively strip
  // language tokens adjacent to explicit subtitle tags in either direction.
  const lang='(?:english|eng|en|french|fre|fra|fr|german|ger|deu|de|spanish|spa|es|italian|ita|it|russian|rus|ru|hindi|hin|japanese|jpn|ja|chinese|chi|zho|zh|korean|kor|ko|portuguese|por|pt|arabic|ara|ar|ukrainian|ukr|dutch|dut|nld|nl|polish|pol|pl|turkish|tur|tr|multi)';
  const sep='[ ._\\-]+';
  const sub='(?:subtitles?|subs?|srt|softsubs?|hardsubs?|forced[ ._\\-]+subs?)';
  const ambiguousSubtitles=new RegExp('(?<![a-z0-9])'+lang+sep+sub+sep+lang+'(?![a-z0-9])','gi');
  const subtitleAmbiguous=ambiguousSubtitles.test(attributes);
  attributes=attributes.replace(ambiguousSubtitles,' ');
  const subtitlePatterns=[
    new RegExp('(?<![a-z0-9])'+lang+sep+sub+'(?![a-z0-9])','gi'),
    new RegExp('(?<![a-z0-9])'+sub+sep+lang+'(?![a-z0-9])','gi'),
    /\b(?:vostfr|engsub|engsubs|engsubbed|subbed)\b/gi
  ];
  for(const pattern of subtitlePatterns)attributes=attributes.replace(pattern,' ');

  // The attribute-only reparse can only narrow languages the full parse found, so
  // skip that second full parse (half the CPU of a search) when it found none.
  const languageFile=parsed.languages?.length?parseFile('Media '+attributes):{languages:[]};
  const countedLanguages=[];
  if(/(?:^|[ ._-])\d+xEng(?:[ ._-]|$)/i.test(attributes))countedLanguages.push('English');
  if(/(?:^|[ ._-])\d+xRus(?:[ ._-]|$)/i.test(attributes))countedLanguages.push('Russian');
  return {...parsed,languages:[...new Set([...(languageFile.languages||[]),...countedLanguages,...(subtitleAmbiguous?['Ambiguous']:[])])]};
}

export function parsedStream(release,cached,file,request,parse=parseRelease) {
  const folder=parse(release.title);
  const filename=file.short_name||file.name.split(/[\\/]/).pop();
  const parsed=parse(filename),fullName=release.title+' '+filename;
  const visualTags=[...new Set([...(folder.visualTags||[]),...(parsed.visualTags||[])])];
  if (/\bIMAX\b/i.test(fullName)&&!visualTags.includes('IMAX'))visualTags.push('IMAX');
  if(/\b3D\b|\b(?:FULL|HALF)[ ._-]*SBS\b/i.test(fullName)&&!visualTags.includes('3D'))visualTags.push('3D');
  if(/\bupscal(?:ed|e|ing)\b/i.test(fullName.replace(/\bIMAX[ ._-]+Enhanced\b/gi,'IMAX'))&&!visualTags.includes('Upscaled'))visualTags.push('Upscaled');
  if(/\bAI[ ._-]*(?:upscal|enhanc|remaster)/i.test(fullName)&&!visualTags.includes('AI'))visualTags.push('AI');
  const concrete=l=>(l||[]).filter(x=>!['Unknown','Original','Dual Audio','Multi','Dubbed'].includes(x));
  // A specific file's concrete language overrides conflicting folder labels.
  const fileLanguages=parsed.languages||[],folderLanguages=folder.languages||[];
  const languages=[...new Set(concrete(fileLanguages).length?fileLanguages: fileLanguages.length?fileLanguages:folderLanguages)];
  return {
    id:`${release.hash}:${file.id}`,type:'debrid',filename,folderName:release.title,size:Number(file.size),folderSize:Number(cached.size)||release.size,
    library:false,service:{id:'torbox',cached:true},addon:{name:'TorBox Direct',preset:{type:'custom'},manifest:{id:'local.torbox.direct'}},torrent:{infoHash:release.hash},
    parsedFile:{...folder,...parsed,title:parsed.title||folder.title,year:parsed.year||folder.year,resolution:parsed.resolution||folder.resolution||'Unknown',quality:parsed.quality||folder.quality||'Unknown',visualTags,audioTags:parsed.audioTags?.length?parsed.audioTags:folder.audioTags||[],audioChannels:parsed.audioChannels?.length?parsed.audioChannels:folder.audioChannels||[],languages:languages.length?languages:['Unknown'],releaseGroup:parsed.releaseGroup||folder.releaseGroup,encode:parsed.encode||folder.encode,seasons:request.season===undefined?[]:[request.season],episodes:request.episode===undefined?[]:[request.episode],editions:[...new Set([...(folder.editions||[]),...(parsed.editions||[])])] },
    _release:release,_cached:cached,_file:file,_titles:[folder.title,parsed.title].filter(Boolean),_fileTitle:parsed.title,_fileYear:parsed.year,
  };
}

export function audioRank(languages,original,mode='balanced') {
  const labels=languages||[];
  const known=labels.filter(x=>!['Unknown','Original','Dual Audio','Multi','Dubbed'].includes(x));
  if(labels.includes('English'))return 0;
  if(mode==='strict'||labels.includes('Ambiguous'))return -1;
  if(mode==='original'&&original&&known.includes(original))return 1;
  if(known.length||labels.includes('Dubbed'))return -1;
  const orig=String(original||'').trim().toLowerCase();
  if(orig&&!['english','en','eng','unknown'].includes(orig)&&mode!=='original')return -1;
  if(labels.includes('Multi')||labels.includes('Dual Audio'))return 3;
  return 2;
}

export function estimatedMbps(size,metadata,request) {
  const parseMinutes=raw=>{
    const hours=typeof raw==='string'&&raw.match(/^\s*(\d+)\s*(?:hours?|hrs?|h)(?:\s*(\d{1,2})\s*(?:minutes?|mins?|m))?\s*$/i);
    const n=hours&&Number(hours[2]||0)<60?Number(hours[1])*60+Number(hours[2]||0):
      typeof raw==='number'?raw:Number(String(raw||'').match(/^\s*(\d+(?:\.\d+)?)\s*(?:mins?|minutes?|m)?\s*$/i)?.[1]);
    return Number.isFinite(n)&&n>=1&&n<=600?n:null;
  };
  const episodeRuntime=request.type==='series'?metadata.episodeRuntimes?.[request.season+':'+request.episode]:null;
  const minutes=parseMinutes(episodeRuntime)??parseMinutes(metadata.runtime)??(request.type==='series'?45:120);
  return Number.isFinite(size)&&size>0?size*8/(minutes*60*1e6):null;
}

export function filterAndSort(streams,userData,metadata,request) {
  const normalize=s=>String(s).normalize('NFKC').replace(/&/g,' and ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const titleWords=normalize(metadata.title).split(' ');
  streams=streams.filter(s=>{
    const p=s.parsedFile;const combined=normalize(s.folderName+' '+s.filename);
    // An indexed media ID does not prove the selected file is the right film.
    if(request.type==='movie'&&s._fileYear&&s._fileTitle&&userData.titleMatching?.enabled
      && ![metadata.title,...metadata.aliases||[]].some(t=>normaliseTitle(t)===normaliseTitle(s._fileTitle)))return false;
    if(!s._release.mediaMatched){
      if(userData.titleMatching?.enabled&&userData.titleMatching.mode==='exact'){
        const title=normalize(metadata.title);
        const latin=s=>normalize(s.replace(/[^\p{Script=Latin}\p{N}\s]/gu,' '));
        if(!s._titles.some(t=>[metadata.title,...metadata.aliases||[]].some(expected=>normaliseTitle(t)===normaliseTitle(expected))||(latin(metadata.title)===title&&latin(t)===title)))return false;
      }else if(!titleWords.every(w=>combined.split(' ').includes(w)))return false;
      if((request.type==='movie'||request.season===1)&&userData.yearMatching?.enabled&&metadata.year&&p.year&&Number(p.year)!==metadata.year)return false;
    }
    if (userData.excludedQualities?.includes(p.quality) || userData.excludedResolutions?.includes(p.resolution)) return false;
    if (userData.excludedKeywords?.some(k=>combined.split(' ').includes(k.toLowerCase()))) return false;
    if (userData.excludedVisualTags?.some(t=>p.visualTags.includes(t))) return false;
    if (userData.requiredResolutions?.length && !userData.requiredResolutions.includes(p.resolution)) return false;
    if (userData.requiredQualities?.length && !userData.requiredQualities.includes(p.quality)) return false;
    if (userData.requiredVisualTags?.length && !userData.requiredVisualTags.some(t=>p.visualTags.includes(t))) return false;
    const required=userData.requiredLanguages||[];
    if(p.languages.includes(metadata.originalLanguage)&&!p.languages.includes('Original'))p.languages=[...p.languages,'Original'];
    if(userData.languageMode){
      s.audioRank=audioRank(p.languages,metadata.originalLanguage,userData.languageMode);
      if(s.audioRank<0)return false;
    }else if (required.length && !p.languages.some(l=>required.includes(l))) return false;
    s.estimatedMbps=estimatedMbps(s.size,metadata,request);
    const budget=Number(userData.bandwidthMbps)||0;
    s.overBudget=budget>0&&(s.estimatedMbps===null||s.estimatedMbps>budget*.6);
    if(userData.hardBandwidthCap&&s.overBudget)return false;
    return true;
  });
  for(const stream of streams)stream.keywordMatched=(userData.preferredKeywords||[]).some(keyword=>(stream.folderName+' '+stream.filename).toLowerCase().includes(keyword.toLowerCase()));
  const ranked=sortNative(streams,{...userData,sortCriteria:{global:[],cached:[],uncached:[],...userData.sortCriteria}},{type:request.type,isAnime:!!(request.anime||metadata.anime)});
  // Resolution is primary. Within each resolution, prefer labelled English and
  // feasible bandwidth, then preserve the native quality/visual ordering.
  const pixels=s=>Number(String(s.parsedFile.resolution).match(/^([0-9]+)p$/)?.[1])||0;
  return ranked.sort((a,b)=>pixels(b)-pixels(a)||(a.audioRank??0)-(b.audioRank??0)||Number(a.overBudget)-Number(b.overBudget));
}

export function formatter(userData,metadata) {return createFormatter({userData,addonName:userData.addonName,originalLanguage:metadata.originalLanguage,year:metadata.year,primaryTitle:metadata.title});}

// The hosted cards use ordinary text, with friendly details above technical metadata.
export const cardName=(resolution,recommended)=>recommended?'★ '+resolution:resolution;

export function compactCard(stream, recommended=false, style='simple') {
  const p=stream.parsedFile||{};
  const clean=v=>typeof v==='string'?v.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ').trim():'';
  const known=v=>clean(v)&&!/^unknown$/i.test(clean(v));
  const list=v=>Array.isArray(v)?[...new Set(v.filter(known).map(clean))]:[];
  const join=v=>[...new Set(v.filter(Boolean))].join(' · ');
  const visual=list(p.visualTags), audio=list(p.audioTags), channels=list(p.audioChannels);
  const resolution=known(p.resolution)?(p.resolution==='2160p'?'4K':clean(p.resolution)):'Video';
  const dv=visual.some(v=>['DV','HDR+DV','DV only'].includes(v));
  const hdr=visual.includes('HDR10+')?'HDR10+':visual.includes('HDR10')?'HDR10':visual.includes('HDR')||visual.includes('HDR+DV')?'HDR':visual.includes('HLG')?'HLG':null;
  const name=cardName(resolution,recommended);
  const languages=list(p.languages).filter(v=>!['Original','Dual Audio','Multi','Dubbed','Ambiguous'].includes(v));
  if(languages.includes('English'))languages.sort((a,b)=>Number(b==='English')-Number(a==='English'));
  const language=languages.length?languages[0]+(languages.length>1?' +'+(languages.length-1):''):stream.audioRank===3?'Multi (unknown)':stream.audioRank===1?'Original audio':'Audio unknown';
  const sound=audio.includes('Atmos')?'Atmos':audio.includes('DTS:X')?'DTS:X':channels.some(c=>['5.1','6.1','7.1'].includes(c))?'Surround':channels.includes('2.0')?'Stereo':null;
  const size=Number(stream.size);
  const sizeLabel=Number.isFinite(size)&&size>0?(size>=1e9?Number((size/1e9).toFixed(2))+' GB':size>=1e6?Math.round(size/1e6)+' MB':Math.round(size/1e3)+' KB'):null;
  const details=join([stream.overBudget?'May buffer':null,language,sizeLabel]);
  const source=known(p.quality)?clean(p.quality):null;
  const format=join([source==='BluRay REMUX'?'REMUX':source,visual.includes('IMAX')?'IMAX':null,
    dv?'DV':null,hdr,sound,...list(p.editions)]);
  const lines=[details,format];
  // Keep lossless sound visible on TV even in Simple mode.
  const detailed=style==='detailed';
  if(!detailed&&!audio.some(tag=>/^(TrueHD|DTS-HD MA)$/i.test(tag)))
    return {name,description:lines.filter(Boolean).join('\n')};
  const techAudio=audio.filter(v=>v!=='Atmos'&&v!=='DTS:X').map(v=>v==='DD+'?'EAC3':v==='DD'?'AC3':v);
  const audioDetail=[techAudio.join(' / '),channels.join(' / ')].filter(Boolean).join(' ');
  lines.push(join([known(p.encode)?clean(p.encode):null,audioDetail,detailed&&visual.includes('10bit')?'10-bit':null,
    detailed&&known(p.releaseGroup)?clean(p.releaseGroup):null]));
  return {name,description:lines.filter(Boolean).join('\n')};
}

// Only stable release attributes; never identify a release family by resolution alone.
export function continuityProfile(s) {
  const p=s.parsedFile||{};
  const norm=v=>typeof v==='string'&&v.toLowerCase()!=='unknown'?v.trim().toLowerCase():'';
  const set=v=>[...new Set((v||[]).map(norm).filter(Boolean))].sort().join(',');
  return {hash:s._release?.hash||s.hash||'',group:norm(p.releaseGroup),resolution:norm(p.resolution),
    quality:norm(p.quality),encode:norm(p.encode),visual:set(p.visualTags),
    audio:set(p.audioTags),channels:set(p.audioChannels),languages:set((p.languages||[]).filter(v=>!['Original','Unknown'].includes(v)))};
}
export function continuityFamily(p) {
  if(!p.group||!p.resolution||!p.quality||!p.encode)return '';
  return JSON.stringify([p.group,p.resolution,p.quality,p.encode,p.visual,p.audio,p.channels,p.languages]);
}
export function continuityMatch(a,b) {
  if(!a||!b)return 0;
  if(a.hash&&a.hash===b.hash)return 2;
  const family=continuityFamily(a);
  return family&&family===continuityFamily(b)?1:0;
}

// The scoring model uses release metadata, not measured picture/audio quality.
// Compatibility is a recommendation preference, not a hardware detection claim.
export function compatibilityRank(stream,profile='auto'){
  if(profile==='auto'||profile==='modern')return 0;
  const p=stream.parsedFile||{},v=p.visualTags||[],a=p.audioTags||[];
  const px=Number(String(p.resolution||'').match(/^(\d+)p$/)?.[1])||0;
  const encode=String(p.encode||'').toLowerCase();
  const dv=v.some(t=>['DV','HDR+DV','DV only'].includes(t));
  const hdr=dv||v.some(t=>/^(HDR|HLG)/.test(t));
  const av1=/av1/.test(encode),hevc=/hevc|h\.?265|x265/.test(encode);
  const knownCodec=/avc|h\.?264|x264/.test(encode)||av1||hevc;
  if(profile==='hdr10')return dv?(v.some(t=>/^HDR(?:10)?(?:\+)?$/.test(t)||t==='HDR+DV')?1:2):av1?1:0;
  if(profile==='sdr')return hdr?2:0;
  if(profile==='legacy'||profile==='web'){
    if(px>1080||hdr||av1||hevc)return 2;
    if(profile==='web'&&stream.filename&&!/\.mp4$/i.test(stream.filename))return 2;
    if(!knownCodec||!px)return 1;
    if(a.some(t=>/truehd|dts/i.test(t)))return 1;
  }
  return 0;
}
export function recommendStream(streams,userData={},previous=null) {
  if(!streams.length)return null;
  const speed=Number(userData.bandwidthMbps),budget=speed>0?speed*.6:Infinity;
  const resolution=s=>Number(String(s.parsedFile?.resolution).match(/^([0-9]+)p$/)?.[1])||0;
  const language=s=>{const rank=s.audioRank??audioRank(s.parsedFile?.languages,undefined,userData.languageMode||'balanced');return rank<0?4:rank;};
  const rate=s=>Number.isFinite(s.estimatedMbps)&&s.estimatedMbps>0?s.estimatedMbps:null;
  const bandwidth=s=>s.overBudget||rate(s)!==null&&rate(s)>budget?2:rate(s)===null&&Number.isFinite(budget)?1:0;
  const quality={'BluRay REMUX':5,'BluRay':4,'WEB-DL':4,'WEBRip':3,'HDRip':2,'HDTV':2,'DVD REMUX':2,'DVDRip':1};
  const score=s=>{
    const p=s.parsedFile||{},v=p.visualTags||[],a=p.audioTags||[],ch=p.audioChannels||[],px=resolution(s);
    const efficiency=p.encode==='AV1'?1.65:p.encode==='HEVC'?1.45:1;
    const target=px>=2160?18:px>=1440?10:px>=1080?5:px>=720?2.5:1.2;
    const adequacy=rate(s)===null?.45:Math.min(1,rate(s)*efficiency/target);
    // Saturate the bitrate benefit; severe compression can outweigh a nominal
    // resolution step. A bitrate estimate is only a weak proxy for quality.
    const pixels=px>=2160?10:px>=1440?8:px>=1080?6:px>=720?3.5:px>=480?1.5:0;
    const visual=(v.includes('IMAX')?1.2:0)+(v.some(t=>['DV','HDR+DV','HDR10+','HDR10','HDR','HLG'].includes(t))?1.3:0);
    const sound=(a.includes('Atmos')||a.includes('DTS:X')?.8:0)+(ch.some(c=>['5.1','6.1','7.1'].includes(c))?.4:0);
    const pressure=Number.isFinite(budget)&&rate(s)!==null?Math.min(1,rate(s)/budget):0;
    const continuity=previous?continuityMatch(continuityProfile(s),previous):0;
    return pixels+(quality[p.quality]||0)*1.3+visual+sound+adequacy*4-((1-adequacy)**2)*5
      +(efficiency>1?.4:0)-pressure*2+(continuity===2?3:continuity===1?2:0)+(s.library?.15:0);
  };
  const device=s=>compatibilityRank(s,userData.deviceProfile);
  const bestDevice=Math.min(...streams.map(device));
  const allOver=streams.filter(s=>device(s)===bestDevice).every(s=>bandwidth(s)===2);
  // Never trade a feasible connection or better audio evidence for continuity.
  // If all streams exceed budget, pick the least demanding in the best audio tier.
  const compare=(a,b)=>device(a)-device(b)||bandwidth(a)-bandwidth(b)||language(a)-language(b)||
    (allOver?(rate(a)??Infinity)-(rate(b)??Infinity):0)||score(b)-score(a)||resolution(b)-resolution(a);
  return streams.reduce((best,s)=>compare(s,best)<0?s:best);
}
