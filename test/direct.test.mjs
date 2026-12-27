import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {TorBox,selectFile,viewerIp,requestViewerIp} from '../src/torbox.mjs';
import {ReleaseIndex} from '../src/index.mjs';
import {DirectEngine} from '../src/engine.mjs';
import {parseRequest} from '../src/catalog.mjs';
import {parsedStream,filterAndSort,formatter,compactCard,recommendStream,continuityProfile,continuityFamily,continuityMatch} from '../src/format.mjs';
const hash='a'.repeat(40);
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
const prefs=JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url),'utf8'));

test('a failed cache check is not accepted just because HTTP is 200',async()=>{
 const api=new TorBox({apiKey:'test-key',fetchImpl:async()=>json({success:false,error:'BAD_TOKEN'})});
 await assert.rejects(()=>api.checkCached([hash]),{code:'BAD_TOKEN'});
});
test('uncached release never triggers account creation',async()=>{
 const calls=[];const api=new TorBox({apiKey:'test-key',fetchImpl:async(url)=>{calls.push(new URL(url).pathname);return json({success:true,data:new URL(url).pathname.endsWith('mylist')?[]:{}});}});
 await assert.rejects(()=>api.ensureOwned(hash),{code:'NO_LONGER_CACHED'});assert.equal(calls.length,2);assert.ok(!calls.some(x=>x.endsWith('createtorrent')));
});
test('a new cached release can only be added with add_only_if_cached',async()=>{
 let form;
 const file={id:4,name:'Movie.mkv',short_name:'Movie.mkv',size:4000};
 const api=new TorBox({apiKey:'test-key',fetchImpl:async(url,options)=>{
  const u=new URL(url);
  if(u.pathname.endsWith('checkcached'))return json({success:true,data:{[hash]:{hash,files:[file]}}});
  if(u.pathname.endsWith('createtorrent')){form=options.body;return json({success:true,data:{torrent_id:77}});}
  return json({success:true,data:u.searchParams.has('id')?{id:77,hash,files:[file]}:[]});
 }});
 await api.ensureOwned(hash);assert.equal(form.get('add_only_if_cached'),'true');assert.equal(form.get('allow_zip'),'false');
});
test('series selection uses the requested episode, not the largest file',()=>{
 const files=[{id:0,name:'Show.S01E01.mkv',size:9000},{id:7,name:'Show.S01E02.mkv',size:2000},{id:9,name:'Show.S02E02.mkv',size:9999}];
 assert.equal(selectFile(files,{season:1,episode:2}).id,7);assert.equal(selectFile(files,{season:3,episode:2}),null);
});
test('movie collections cannot silently select the largest unrelated movie',()=>{
 const files=[{id:1,name:'Dunkirk.2017.mkv',size:8000},{id:2,name:'Interstellar.2014.mkv',size:6000}];
 assert.equal(selectFile(files,{title:'Interstellar'}).id,2);assert.equal(selectFile(files,{title:'Inception'}),null);
});
test('persistent index retains exact ID mappings and accepts title punctuation safely',()=>{
 const index=new ReleaseIndex();try{index.import([{hash,title:"Director's Film 2160p",size:1,media:['movie:tt123']}],'test');assert.equal(index.search('movie:tt123','unrelated')[0].hash,hash);assert.deepEqual(index.search('movie:tt456',"' OR 1=1 --"),[]);}finally{index.close();}
});
test('reuses actual AIO custom formatter for the current 4K DV IMAX card',async()=>{
 const release={hash,title:'Project.Hail.Mary.2026.IMAX.2160p.UHD.BluRay.REMUX.DV.HDR.TrueHD.Atmos.7.1.HEVC',size:85005579251};
 const stream=parsedStream(release,{size:release.size},{id:0,name:release.title+'.mkv',size:release.size},{type:'movie'});
 const actual=await formatter(prefs,{title:'Project Hail Mary',year:2026}).format(stream);
 assert.equal(actual.name,'𝟜𝕂 𝔻𝕍  ·  𝕀𝕄𝔸𝕏');assert.match(actual.description,/TB ✓  ·  ◈ 𝟖𝟓.𝟎𝟏 ɢʙ/);
});
test('SDR is not mislabelled as HDR',()=>{
 const r={hash,title:'Dark.S01E02.1080p.WEB-DL.SDR',size:100};const s=parsedStream(r,{size:100},{id:0,name:r.title+'.mkv',size:100},{season:1,episode:2});assert.ok(!s.parsedFile.visualTags.includes('HDR'));
});
test('catalog ID parser does not accept a malformed episode',()=>{assert.throws(()=>parseRequest('series','tt123:undefined:1'));assert.equal(parseRequest('series','tt123:1:2').episode,2);});
test('signed playback tokens reject edits and expiry',()=>{
 const engine=new DirectEngine({index:{},torbox:{},userData:prefs,signingKey:'test-signing-key'});
 const token=engine.sign({h:hash,exp:Date.now()+10000});assert.equal(engine.verify(token).h,hash);assert.throws(()=>engine.verify('x'+token),{code:'INVALID_LINK'});assert.throws(()=>engine.verify(engine.sign({exp:1})),{code:'EXPIRED_LINK'});
});
test('current preferences rank IMAX and DV ahead of ordinary 4K',()=>{
 const release=title=>({hash,title,size:100});const make=title=>parsedStream(release(title),{size:100},{id:0,name:title+'.mkv',size:100},{type:'movie'});
 const rows=[make('Example.2026.2160p.BluRay.REMUX'),make('Example.2026.IMAX.2160p.BluRay.REMUX.DV.HDR')];
 const ordered=filterAndSort(rows,prefs,{title:'Example',year:2026},{type:'movie'});assert.match(ordered[0].folderName,/IMAX/);
});

test('shared-index requests cannot borrow a similarly named title from another media ID',()=>{
 const index=new ReleaseIndex();
 try{
  index.import([{hash,title:'Up.In.The.Air.2009.2160p.BluRay.REMUX',media:['movie:tt1193138']}],'fixture');
  assert.equal(index.search('movie:tt1049413','Up',500,{titleFallback:false}).length,0);
  const make=title=>parsedStream({hash,title,size:100},{size:100},{id:0,name:title+'.mkv',size:100},{type:'movie'});
  assert.equal(filterAndSort([make('Up.In.The.Air.2009.2160p.BluRay.REMUX')],prefs,{title:'Up',year:2009},{type:'movie'}).length,0);
  assert.equal(filterAndSort([make('Up.2009.2160p.BluRay.REMUX')],prefs,{title:'Up',year:2009},{type:'movie'}).length,1);
  assert.equal(filterAndSort([make('The.Office.UK.2001.S01E01.1080p.WEB-DL')],prefs,{title:'The Office',year:2005},{type:'series',season:1}).length,0);
 }finally{index.close();}
});

test('an exact IMDb association survives a catalog release-year discrepancy',()=>{
 const release={hash,title:'Seven.Samurai.1954.2160p.BluRay.REMUX',size:100,mediaMatched:true};
 const stream=parsedStream(release,{size:100},{id:0,name:release.title+'.mkv',size:100},{type:'movie'});
 assert.equal(filterAndSort([stream],prefs,{title:'Seven Samurai',year:1956},{type:'movie'}).length,1);
 stream._release={...release,mediaMatched:false};
 assert.equal(filterAndSort([stream],prefs,{title:'Seven Samurai',year:1956},{type:'movie'}).length,0);
});

test('AI upscaled and 3D releases obey the visual-tag exclusions',()=>{
 const profile={excludedVisualTags:['3D','AI','Upscaled']};
 for(const title of ['Example.2026.2160p.AI.Upscale','Example.2026.1080p.3D.FULL-SBS','Example.2026.Upscaled.4K']){
  const s=parsedStream({hash,title,size:100},{size:100},{id:0,name:title+'.mkv',size:100},{type:'movie'});
  assert.equal(filterAndSort([s],profile,{title:'Example',year:2026},{type:'movie'}).length,0,title);
 }
 const title='Example (2026) {edition-IMAX} [IMAX Enhanced][WEBDL-2160p][DV HDR10][HEVC]-SiC';
 const legitimate=parsedStream({hash,title,size:100},{size:100},{id:0,name:title+'.mkv',size:100},{type:'movie'});
 assert.ok(!legitimate.parsedFile.visualTags.includes('Upscaled'));
 assert.equal(filterAndSort([legitimate],profile,{title:'Example',year:2026},{type:'movie'}).length,1);
});

test('compact cards use plain resolution, friendly audio and size, technical details last',()=>{
 const s={size:64800000000,audioRank:0,overBudget:false,parsedFile:{resolution:'2160p',quality:'BluRay REMUX',visualTags:['IMAX','DV','HDR10','10bit'],audioTags:['TrueHD','Atmos'],audioChannels:['7.1'],languages:['English','Japanese','Original'],encode:'HEVC',releaseGroup:'FraMeSToR'}};
 assert.deepEqual(compactCard(s),{name:'4K',description:'English +1 · 64.8 GB\nREMUX · IMAX · DV · HDR10 · Atmos\nHEVC · TrueHD 7.1'});
 assert.deepEqual(compactCard(s,true,'detailed'),{name:'★ 4K',description:'English +1 · 64.8 GB\nREMUX · IMAX · DV · HDR10 · Atmos\nHEVC · TrueHD 7.1 · 10-bit · FraMeSToR'});
 const fallback=compactCard({size:142290000,audioRank:2,overBudget:true,parsedFile:{resolution:'1080p',languages:['Unknown'],quality:'Unknown',encode:'Unknown'}});
 assert.deepEqual(fallback,{name:'1080p',description:'May buffer · Audio unknown · 142 MB'});
 assert.deepEqual(compactCard({size:850000000,parsedFile:{resolution:'720p',audioTags:['AAC'],audioChannels:['2.0'],languages:['English'],quality:'WEBRip',encode:'AVC'}}),{name:'720p',description:'English · 850 MB\nWEBRip · Stereo'});
});

test('compact language labels do not expand with multilingual packs',()=>{
 const render=languages=>compactCard({size:582e6,parsedFile:{resolution:'1080p',languages}}).description;
 assert.equal(render(['Danish','Finnish','English','Swedish','Norwegian','Original','Multi']),'English +4 · 582 MB');
 assert.equal(render(['English','Spanish','Korean']),'English +2 · 582 MB');
 assert.equal(render(['English','English','Original']),'English · 582 MB');
 assert.equal(render(['French','Japanese']),'French +1 · 582 MB');
});

test('recommendation balances bandwidth, language, resolution and source without changing display order',()=>{
 const make=(res,rate,over=false,rank=0,quality='WEB-DL',encode='HEVC')=>({estimatedMbps:rate,overBudget:over,audioRank:rank,parsedFile:{resolution:res,quality,encode,languages:rank===0?['English']:['Unknown']}});
 const huge=make('2160p',80,true),unknown=make('2160p',20,false,2),good=make('1080p',5),low=make('720p',2);
 const candidates=[huge,unknown,good,low];
 const prefs={bandwidthMbps:100};
 const selected=recommendStream(candidates,prefs);
 assert.equal(selected,good);
 assert.deepEqual(candidates,[huge,unknown,good,low]);
 assert.equal(candidates.filter(s=>compactCard(s,s===selected).name.startsWith('★ ')).length,1);
 const tiny=make('1080p',.4,false,0,'Unknown','AVC'),proper=make('1080p',5),bloated=make('1080p',45);
 assert.equal(recommendStream([tiny,bloated,proper],prefs),proper);
 const feasible4k=make('2160p',18);
 assert.equal(recommendStream([good,feasible4k],prefs),feasible4k);
 assert.equal(recommendStream([huge,make('1080p',65,true)],prefs).estimatedMbps,65);
 assert.equal(recommendStream([],prefs),null);
 assert.equal(recommendStream([low],prefs),low);
});

test('severe compression can outweigh nominal 4K, and continuity cannot override safety',()=>{
 const make=(res,rate,group,overBudget=false,audioRank=0,hash=group)=>({hash,estimatedMbps:rate,overBudget,audioRank,parsedFile:{resolution:res,quality:'WEB-DL',encode:'HEVC',releaseGroup:group,languages:audioRank===0?['English']:['Unknown']}});
 const normal=make('1080p',5,'A'),thin=make('2160p',.6,'B'),similar=make('1080p',5,'C');
 const prefs={bandwidthMbps:100};
 assert.equal(recommendStream([thin,normal],prefs),normal);
 assert.equal(recommendStream([normal,similar],prefs,continuityProfile(similar)),similar);
 assert.equal(recommendStream([normal,make('1080p',90,'C',true)],prefs,continuityProfile(similar)),normal);
 assert.equal(recommendStream([normal,make('1080p',5,'C',false,2)],prefs,continuityProfile(similar)),normal);
 assert.equal(continuityMatch(continuityProfile(similar),continuityProfile(make('1080p',5,'C',false,0,'different'))),1);
 assert.notEqual(continuityFamily(continuityProfile(normal)),continuityFamily(continuityProfile(similar)));
 assert.equal(continuityFamily(continuityProfile(make('1080p',5,''))),'');
});

const playFile={id:0,name:'Example.S01E01.mkv',short_name:'Example.S01E01.mkv',size:123456};
const playHash='e'.repeat(40);
const success=data=>json({success:true,data});
function playbackFixture({link='https://store.tb-cdn.io/video.mkv',owned,resolveItem,onLink}={}){
 const calls=[];
 const item={id:19,hash:playHash,files:[playFile],download_finished:true,download_present:true};
 const api=new TorBox({apiKey:'fixture-play-key',fetchImpl:async(url,options)=>{
  const u=new URL(url);calls.push(u);
  if(u.pathname.endsWith('checkcached'))return success({[playHash]:{hash:playHash,files:[playFile]}});
  if(u.pathname.endsWith('mylist'))return success(u.searchParams.has('id')?(resolveItem?.(u)||item):(owned?.(u)||[item]));
  if(u.pathname.endsWith('createtorrent')){assert.equal(options.body.get('add_only_if_cached'),'true');return success({torrent_id:item.id});}
  if(u.pathname.endsWith('requestdl'))return onLink?.(u)||success(link);
  throw Error('unexpected route');
 }});
 return {api,calls,item};
}
test('playback validates every official CDN and rejects lookalikes, insecure links and credentials',async()=>{
 for(const tld of ['app','cx','io','pw','sh','st','to','earth']){
  const link='https://store.tb-cdn.'+tld+'/video.mkv';
  const {api}=playbackFixture({link});assert.equal((await api.playback(playHash,playFile)).url,link);
 }
 for(const link of ['https://tb-cdn.io.evil.example/video','https://evil-tb-cdn.io/video','http://store.tb-cdn.io/video','https://user:pass@store.tb-cdn.io/video','https://store.tb-cdn.io:8443/video','not-a-url']){
  const {api}=playbackFixture({link});await assert.rejects(api.playback(playHash,playFile),{code:'BAD_PLAYBACK_LINK'});
 }
});
test('viewer IP validation, link deduplication and IP-specific cache isolation',async()=>{
 assert.equal(viewerIp('::ffff:8.8.8.8'),'8.8.8.8');
 for(const bad of ['127.0.0.1','10.0.0.1','172.16.0.1','192.168.1.1','::1','8.8.8.8,1.1.1.1','garbage'])assert.equal(viewerIp(bad),undefined);
 const {api,calls}=playbackFixture();
 await Promise.all(Array.from({length:10},()=>api.playback(playHash,playFile,{clientIp:'8.8.8.8'})));
 await api.playback(playHash,playFile,{clientIp:'8.8.8.8'});
 await api.playback(playHash,playFile,{clientIp:'1.1.1.1'});
 const links=calls.filter(u=>u.pathname.endsWith('requestdl'));
 assert.equal(links.length,2);assert.deepEqual(links.map(u=>u.searchParams.get('user_ip')),['8.8.8.8','1.1.1.1']);
 assert.equal(links[0].searchParams.get('file_id'),'0');assert.equal(links[0].searchParams.get('zip_link'),'false');
});
test('stale item recovery refreshes the owned library and retries exactly once',async()=>{
 let attempts=0;
 const {api,calls}=playbackFixture({owned:u=>[{id:u.searchParams.get('bypass_cache')==='true'?19:18,hash:playHash,files:[playFile]}],onLink:u=>{attempts++;return u.searchParams.get('torrent_id')==='18'?json({success:false,error:'ITEM_NOT_FOUND'},404):success('https://store.tb-cdn.io/video.mkv');}});
 assert.equal((await api.playback(playHash,playFile)).torrentId,19);assert.equal(attempts,2);
 assert.ok(calls.some(u=>u.pathname.endsWith('mylist')&&u.searchParams.get('bypass_cache')==='true'));
});
test('readiness polling and conservative path matching never guess an ambiguous file',async()=>{
 const {api,calls}=playbackFixture({owned:()=>[{id:19,hash:playHash,download_finished:false,files:[]}],resolveItem:()=>({id:19,hash:playHash,download_finished:true,download_present:true,files:[{...playFile,id:8,name:'Folder/Example.S01E01.mkv',short_name:undefined}]})});
 assert.equal((await api.playback(playHash,playFile)).fileId,8);
 assert.ok(calls.some(u=>u.searchParams.has('id')));
 const duplicates=[{...playFile,id:8,name:'One/Example.S01E01.mkv',short_name:undefined},{...playFile,id:9,name:'Two/Example.S01E01.mkv',short_name:undefined}];
 const ambiguous={id:19,hash:playHash,files:duplicates};
 const second=playbackFixture({owned:()=>[ambiguous],resolveItem:()=>ambiguous});
 await assert.rejects(second.api.playback(playHash,playFile),{code:'FILE_NOT_FOUND'});
 const n=second.calls.length;await assert.rejects(second.api.playback(playHash,playFile),{code:'FILE_NOT_FOUND'});assert.equal(second.calls.length,n);
 assert.ok(!second.calls.some(u=>u.pathname.endsWith('requestdl')));
});
test('API rate limits and auth failures survive response conversion',async()=>{
 const api=new TorBox({apiKey:'fixture',fetchImpl:async()=>new Response('rate limited',{status:429})});
 await assert.rejects(api.account(),{code:'RATE_LIMIT_EXCEEDED',status:429});
 const denied=new TorBox({apiKey:'fixture',fetchImpl:async()=>json({success:false,error:'BAD_TOKEN'},403)});
 await assert.rejects(denied.account(),{code:'BAD_TOKEN',status:401});
});
test('library pagination rejects repeated pages instead of looping forever',async()=>{
 const page=Array.from({length:1000},(_,id)=>({id,hash:playHash}));
 let requests=0;const api=new TorBox({apiKey:'fixture',fetchImpl:async()=>{requests++;return success(page);}});
 await assert.rejects(api.listOwned(),{code:'TORBOX_INVALID_LIST'});assert.equal(requests,2);
});

test('file selection recognizes episode air dates and season context without wrong-episode fallback',()=>{
 const files=[{id:0,name:'Show.2026.11.28.mkv',size:900},{id:1,name:'Show.2026.11.29.mkv',size:100}];
 assert.equal(selectFile(files,{season:2,episode:9,airDate:'2026-11-29'}).id,1);
 assert.equal(selectFile(files,{season:2,episode:9,airDate:'2026-11-30'}),null);
 assert.equal(selectFile([{id:0,name:'opaque.mkv',size:100}],{season:2,episode:9,folderName:'Show.S02E09.1080p'}).id,0);
 assert.equal(selectFile([{id:0,name:'Show.S02E08.mkv',size:100}],{season:2,episode:9,folderName:'Show.S02E09.1080p'}),null);
});

test('existing finished account file plays without consulting public cache or creating a download',async()=>{
 const calls=[];
 const api=new TorBox({apiKey:'fixture',fetchImpl:async url=>{
  const u=new URL(url);calls.push(u.pathname);
  if(u.pathname.endsWith('mylist'))return success([{id:19,hash:playHash,download_finished:true,download_present:true,files:[playFile]}]);
  if(u.pathname.endsWith('requestdl'))return success('https://store.tb-cdn.io/video.mkv');
  throw Error('unexpected public cache request or account mutation');
 }});
 assert.equal((await api.playback(playHash,playFile)).fileId,0);
 assert.deepEqual(calls,['/v1/api/torrents/mylist','/v1/api/torrents/requestdl']);
});

test('public cache files may omit IDs and must never share private fields',async()=>{
 const hash='6'.repeat(40),file={name:'Example.2026.1080p.mkv',size:123456,private_url:'do-not-share',opensubtitles_hash:'1234567890abcdef'};
 const calls=[];
 const make=()=>new TorBox({apiKey:'fixture',fetchImpl:async(url,options)=>{
  const u=new URL(url);calls.push(u.searchParams.get('list_files'));
  return success({[hash]:{hash,size:file.size,account_id:999,files:[file]}});
 }});
 const a=await make().checkCached([hash]),b=await make().checkCached([hash]);
 assert.deepEqual(calls,['true','false']);
 for(const item of [a.get(hash),b.get(hash)]){
  assert.equal(item.account_id,undefined);assert.equal(item.files[0].private_url,undefined);
  assert.equal(item.files[0].id,0);assert.equal(item.files[0].opensubtitles_hash,'1234567890abcdef');
 }
});
test('cache file IDs are not trusted to break ambiguous filename ties',async()=>{
 const short='Example.S01E01.mkv';
 const duplicate=[{id:0,name:'A/'+short,short_name:short,size:playFile.size},{id:1,name:'B/'+short,short_name:short,size:playFile.size}];
 const item={id:19,hash:playHash,files:duplicate};
 const {api}=playbackFixture({owned:()=>[item],resolveItem:()=>item});
 await assert.rejects(api.playback(playHash,{id:0,short_name:short,size:playFile.size}),{code:'FILE_NOT_FOUND'});
 assert.equal((await api.playback(playHash,{id:0,name:'B/'+short,short_name:short,size:playFile.size})).fileId,1);
});
test('content hashes resolve renamed files and reject contradictory hashes',async()=>{
 const v='1234567890abcdef';
 const item={id:19,hash:playHash,files:[{...playFile,name:'Renamed.mkv',short_name:'Renamed.mkv',id:12,opensubtitles_hash:v}]};
 const {api}=playbackFixture({owned:()=>[item],resolveItem:()=>item});
 const target=await api.playback(playHash,{...playFile,opensubtitles_hash:v});
 assert.equal(target.fileId,12);assert.equal(target.videoHash,v);
 await assert.rejects(api.playback(playHash,{...playFile,name:'Renamed.mkv',short_name:'Renamed.mkv',opensubtitles_hash:'abcdef1234567890'}),{code:'FILE_NOT_FOUND'});
});

test('upstream Retry-After cooldown is endpoint-specific and avoids repeat requests',async()=>{
 const calls=[];
 const api=new TorBox({apiKey:'fixture',fetchImpl:async url=>{
  const u=new URL(url);calls.push(u.pathname);
  if(u.pathname.endsWith('/user/me'))return new Response('rate limited',{status:429,headers:{'Retry-After':'37'}});
  if(u.pathname.endsWith('/mylist'))return success([]);
  throw Error('unexpected');
 }});
 await assert.rejects(api.account(),{code:'RATE_LIMIT_EXCEEDED',status:429,retryAfter:37});
 await assert.rejects(api.account(),error=>error.code==='RATE_LIMIT_EXCEEDED'&&error.retryAfter>0&&error.retryAfter<=37);
 assert.deepEqual(await api.listOwned(),[]);
 assert.deepEqual(calls,['/v1/api/user/me','/v1/api/torrents/mylist']);
});
test('file episode evidence overrides misleading parent folders and combined episodes do not start at the wrong episode',()=>{
 const files=[{id:0,name:'Show.S01E01/Show.S01E02.mkv',size:100},{id:1,name:'Show.S01E02/Show.S01E01.mkv',size:200}];
 assert.equal(selectFile(files,{season:1,episode:1}).id,1);
 assert.equal(selectFile(files,{season:1,episode:2}).id,0);
 const combined={id:2,name:'Show.S01E01-E02.1080p.mkv',size:300};
 assert.equal(selectFile([combined],{season:1,episode:2}),null);
 assert.equal(selectFile([combined],{season:1,episode:1}).id,2);
 assert.equal(selectFile([combined,files[1]],{season:1,episode:1}).id,1);
});
test('movie collections prefer the requested release year and catalog aliases',()=>{
 const files=[{id:0,name:'Example.1980.1080p.mkv',size:1000},{id:1,name:'Example.2026.1080p.mkv',size:500}];
 assert.equal(selectFile(files,{title:'Example',year:2026}).id,1);
 assert.equal(selectFile(files,{title:'Example',year:2010}),null);
 assert.equal(selectFile(files,{title:'Alternate Title',aliases:['Example'],year:2026}).id,1);
});

test('TV cards keep the recommendation and resolution separate from the description',()=>{
 const web={size:8530000000,parsedFile:{resolution:'2160p',quality:'WEB-DL',visualTags:['DV','HDR10'],languages:['English','French']}};
 assert.deepEqual(compactCard(web,true),{name:'★ 4K',description:'English +1 · 8.53 GB\nWEB-DL · DV · HDR10'});
 const remux={size:28300000000,parsedFile:{resolution:'2160p',quality:'BluRay REMUX',visualTags:['DV'],audioTags:['TrueHD','Atmos'],audioChannels:['7.1'],encode:'HEVC',releaseGroup:'FraMeSToR'}};
 assert.deepEqual(compactCard(remux),{name:'4K',description:'Audio unknown · 28.3 GB\nREMUX · DV · Atmos\nHEVC · TrueHD 7.1'});
});

test('prefer standalone episodes to 1x01 ranges without parsing unrelated episodes',()=>{
 const solo={id:1,name:'Example.1x01.1080p.mkv',size:100};
 for(const tag of ['1x01-02','1x01-1x02']){
   const combined={id:2,name:'Example.'+tag+'.1080p.mkv',size:200};
   assert.equal(selectFile([combined,solo],{season:1,episode:1}),solo);
   assert.equal(selectFile([combined],{season:1,episode:2}),null);
   assert.equal(selectFile([combined],{season:1,episode:1}),combined);
 }
 const files=Array.from({length:30},(_,i)=>({id:i,name:'Example.S01E'+String(i+1).padStart(2,'0')+'.mkv',size:100}));
 const parsed=[];
 assert.equal(selectFile(files,{season:1,episode:12,parse:name=>{parsed.push(name);return {};}}),files[11]);
 assert.deepEqual(parsed,[files[11].name]);
 parsed.length=0;
 assert.equal(selectFile(files,{season:1,episode:12,warmNext:true,parse:name=>{parsed.push(name);return {};}}),files[11]);
 assert.deepEqual(parsed,[files[11].name,files[12].name]);
 for(const tag of ['1x01','S01E01']){
   const hd={id:3,name:'Example.'+tag+'-720p.mkv',size:250};
   assert.equal(selectFile([solo,hd],{season:1,episode:1}),hd);
 }
});
