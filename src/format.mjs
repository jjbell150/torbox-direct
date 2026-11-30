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
  const raw=metadata.runtime;
  let minutes=typeof raw==='number'?raw:Number(String(raw||'').match(/^\s*(\d+(?:\.\d+)?)(?:\s*(?:min|minutes|m))?\s*$/i)?.[1]);
  if(!Number.isFinite(minutes)||minutes<1||minutes>600)minutes=request.type==='series'?45:120;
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
export function compactCard(stream, recommended=false) {
  const p=stream.parsedFile||{};
  const clean=v=>typeof v==='string'?v.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ').trim():'';
  const known=v=>clean(v)&&!/^unknown$/i.test(clean(v));
  const list=v=>Array.isArray(v)?[...new Set(v.filter(known).map(clean))]:[];
  const join=v=>[...new Set(v.filter(Boolean))].join(' · ');
  const visual=list(p.visualTags), audio=list(p.audioTags), channels=list(p.audioChannels);
  const resolution=known(p.resolution)?(p.resolution==='2160p'?'4K':clean(p.resolution)):'Video';
  const dv=visual.some(v=>['DV','HDR+DV','DV only'].includes(v));
  const hdr=visual.includes('HDR10+')?'HDR10+':visual.includes('HDR10')?'HDR10':visual.includes('HDR')||visual.includes('HDR+DV')?'HDR':visual.includes('HLG')?'HLG':null;
  const name=join([resolution,recommended?'Recommended':null,visual.includes('IMAX')?'IMAX':null,dv?'Dolby Vision':null,hdr, ...list(p.editions)]);
  const languages=list(p.languages).filter(v=>!['Original','Dual Audio','Multi','Dubbed','Ambiguous'].includes(v));
  if(languages.includes('English'))languages.sort((a,b)=>Number(b==='English')-Number(a==='English'));
  const language=languages.length?languages[0]+(languages.length>1?' +'+(languages.length-1):''):stream.audioRank===3?'Multi (unconfirmed)':stream.audioRank===1?'Original audio (labelled)':'Audio language unconfirmed';
  const sound=audio.includes('Atmos')?'Atmos':audio.includes('DTS:X')?'DTS:X':channels.some(c=>['5.1','6.1','7.1'].includes(c))?'Surround':channels.includes('2.0')?'Stereo':null;
  const size=Number(stream.size);
  const sizeLabel=Number.isFinite(size)&&size>0?(size>=1e9?Number((size/1e9).toFixed(2))+' GB':size>=1e6?Math.round(size/1e6)+' MB':Math.round(size/1e3)+' KB'):null;
  const details=join([language,sound,sizeLabel,stream.overBudget?'May buffer':null]);
  const techAudio=audio.filter(v=>v!=='Atmos'&&v!=='DTS:X').map(v=>v==='DD+'?'EAC3':v==='DD'?'AC3':v);
  const audioDetail=[techAudio.join(' / '),channels.join(' / ')].filter(Boolean).join(' ');
  const technical=join([known(p.quality)?clean(p.quality):null,known(p.encode)?clean(p.encode):null,audioDetail,visual.includes('10bit')?'10-bit':null,known(p.releaseGroup)?clean(p.releaseGroup):null]);
  return {name,description:[details,technical].filter(Boolean).join('\n')};
}

// Pick one practical default independently of the display order. Metadata is
// inferred from release labels; no playback quality or audio-track guarantees.
export function recommendStream(streams, userData={}) {
  if (!streams.length) return null;
  const speed=Number(userData.bandwidthMbps);
  const budget=speed>0?speed*.6:Infinity;
  const resolution=s=>Number(String(s.parsedFile?.resolution).match(/^([0-9]+)p$/)?.[1])||0;
  const audio=s=>s.audioRank??audioRank(s.parsedFile?.languages,undefined,userData.languageMode||'balanced');
  const language=s=>{const rank=audio(s);return rank<0?4:rank;};
  const bandwidth=s=>s.overBudget?2:!Number.isFinite(s.estimatedMbps)&&Number.isFinite(budget)?1:0;
  const quality={'BluRay REMUX':5,'BluRay':4,'WEB-DL':4,'WEBRip':3,'HDRip':2,'HDTV':2,'DVD REMUX':2,'DVDRip':1};
  const score=s=>{
    const p=s.parsedFile||{},v=p.visualTags||[],a=p.audioTags||[],ch=p.audioChannels||[];
    const px=resolution(s);
    const efficient=['HEVC','AV1'].includes(p.encode);
    // Broad, intentionally capped bitrate proxy: diminishing returns, not a
    // measurement of picture quality. Efficient codecs need less data.
    const rate=Number(s.estimatedMbps)||0;
    const target=px>=2160?18:px>=1440?10:px>=1080?5:px>=720?2.5:1.2;
    const adequacy=Math.min(1,rate*(efficient?1.5:1)/target);
    const visual=(v.includes('IMAX')?1.5:0)+(v.some(t=>['DV','HDR+DV','HDR10+','HDR10','HDR','HLG'].includes(t))?1.5:0);
    const sound=(a.includes('Atmos')||a.includes('DTS:X')?1:0)+(ch.some(c=>['5.1','6.1','7.1'].includes(c))?.5:0);
    const pressure=Number.isFinite(budget)&&rate>0?Math.min(1,rate/budget):0;
    return (quality[p.quality]||0)*1.3+visual+sound+adequacy*3+(efficient?.4:0)-pressure*1.5;
  };
  // Audio confidence takes precedence among viable releases; a known
  // over-budget release never wins over one that fits. Unknown estimates
  // are preferred to known over-budget releases, but not measured fits.
  const compare=(a,b)=>bandwidth(a)-bandwidth(b)||language(a)-language(b)||
    resolution(b)-resolution(a)||score(b)-score(a)||
    (bandwidth(a)===2?(a.estimatedMbps??Infinity)-(b.estimatedMbps??Infinity):0);
  // If nothing fits, minimize estimated load before resolution, after language.
  const allOver=streams.every(s=>bandwidth(s)===2);
  return streams.reduce((best,s)=>{
    const diff=allOver?language(s)-language(best)||(s.estimatedMbps??Infinity)-(best.estimatedMbps??Infinity)||compare(s,best):compare(s,best);
    return diff<0?s:best;
  });
}
