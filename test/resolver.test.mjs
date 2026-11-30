import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ReleaseIndex} from '../src/index.mjs';
import {DirectEngine} from '../src/engine.mjs';
import {HashDiscovery,mergeReleaseCandidates} from '../src/discovery.mjs';
import {MetadataSeed} from '../src/seed.mjs';
import {selectFile} from '../src/torbox.mjs';
const prefs=JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url),'utf8'));

test('a movie inside an account collection is discoverable without being in the public index',async()=>{
 const hash='d'.repeat(40),index=new ReleaseIndex(),libraryIndex=new ReleaseIndex();
 const requested={id:13,name:'Collection/Example (2026)/Example (2026) {edition-IMAX} [IMAX Enhanced][WEBDL-2160p][DV HDR10][HEVC]-SiC.mkv',size:21498194564};
 const unrelated={id:23,name:'Collection/Other Film (2026)/Other.Film.2026.2160p.mkv',size:43611856468};
 const files=[requested,unrelated];
 const engine=new DirectEngine({index,libraryIndex,userData:prefs,signingKey:'fixture',torbox:{listOwned:async()=>[{hash,name:'Movie Universe Collection',size:100000000000,files}],checkCached:async hashes=>new Map(hashes.map(h=>[h,{hash:h,size:100000000000,files}]))},fetchImpl:async url=>new Response(JSON.stringify(new URL(url).hostname==='v3-cinemeta.strem.io'?{meta:{name:'Example',releaseInfo:'2026'}}:new URL(url).hostname==='api.knaben.org'?{hits:[]}:[]))});
 try{
  const result=await engine.search('movie','tt123','https://fixture.invalid/config');
  assert.equal(result.streams.length,1);assert.equal(result.streams[0].behaviorHints.videoSize,requested.size);
  assert.ok(result.streams[0].behaviorHints.filename.startsWith('Example (2026)'));
  const payload=JSON.parse(Buffer.from(result.streams[0].url.split('/play/')[1].split('.')[0],'base64url'));
  assert.equal(payload.f,13,'the larger unrelated movie is never selected');
 }finally{index.close();libraryIndex.close();}
});

test('bare anime episode numbers select the requested episode without largest-file guessing',()=>{
 const files=[{id:1,name:'[Group] Inferno Cop - 01 [1080p][ABC12345].mkv',size:165407111},{id:2,name:'[Group] Inferno Cop - 02 [1080p][DEF12345].mkv',size:200000000}];
 assert.equal(selectFile(files,{season:1,episode:1,anime:true,absoluteEpisode:1,folderName:'Inferno Cop 01-13'}).id,1);
 assert.equal(selectFile(files,{season:1,episode:3,anime:true,absoluteEpisode:3}),null);
 assert.equal(selectFile(files,{season:1,episode:1,anime:false}),null);
 assert.equal(selectFile(files,{season:1,episode:1,anime:true,absoluteEpisode:1,folderName:'Inferno Cop S02'}),null);
});

test('independent discovery validates titles and keeps unverified title matches separate from authoritative IDs',async()=>{
 const index=new ReleaseIndex(),hash='e'.repeat(40),calls=[];
 const discovery=new HashDiscovery(index,{fetchImpl:async(url,options)=>{
  calls.push(new URL(url).hostname);assert.equal(options.headers?.Authorization,undefined);
  return new Response(JSON.stringify({hits:[{hash,title:'Example.2026.IMAX.2160p.WEB-DL',bytes:100},{hash:'f'.repeat(40),title:'Example.Other.Film.2026.2160p.WEB-DL',bytes:200}]}));
 }});
 try{
  const request={type:'movie',key:'movie:tt123'};await discovery.candidates(request,{title:'Example',year:2026});
  const rows=index.search(request.key,'Example',1500,{titleFallback:false});
  assert.equal(rows.length,1);assert.equal(rows[0].hash,hash);assert.equal(rows[0].mediaMatched,0);
  assert.ok(calls.every(host=>['api.knaben.org','stremthru.13377001.xyz'].includes(host)));
  const before=calls.length;await discovery.candidates(request,{title:'Example',year:2026});assert.equal(calls.length,before);
 }finally{index.close();}
});

test('verified ID association cannot be overwritten by title-only duplicate',()=>{
 const hash='a'.repeat(40);
 const verified={hash,title:'Example.2026',mediaTrusted:true};
 const unverified={hash,title:'Example',mediaTrusted:false};
 assert.deepEqual(mergeReleaseCandidates([verified,unverified]),[verified]);
 assert.deepEqual(mergeReleaseCandidates([unverified,verified]),[verified]);
});
test('incomplete discovery is marked partial and retried instead of cached for an hour',async()=>{
 const index=new ReleaseIndex();let failing=true,calls=0;
 const hash='a'.repeat(40),request={type:'movie',key:'movie:tt9876543'},metadata={title:'Example',year:2026,imdb:'tt9876543'};
 const discovery=new HashDiscovery(index,{fetchImpl:async url=>{
  calls++;
  if(new URL(url).hostname==='api.knaben.org')return new Response(JSON.stringify({hits:[{hash,title:'Example.2026.2160p.WEB-DL',bytes:100}]}));
  if(failing)return new Response('{}',{status:503});
  return new Response(JSON.stringify({channel:{items:[]}}));
 }});
 try{
  const first=await discovery.candidates(request,metadata);assert.equal(first.complete,false);
  const state=index.getMetadata('hash-index:v6:'+request.key);assert.equal(state.complete,false);
  index.db.prepare('UPDATE metadata SET updated_at=? WHERE media=?').run(Date.now()-6000,'hash-index:v6:'+request.key);
  const before=calls;failing=false;const second=await discovery.candidates(request,metadata);
  assert.equal(second.complete,true);assert.ok(calls>before);
 }finally{index.close();}
});
test('private library snapshot prunes deleted entries',()=>{
 const index=new ReleaseIndex();const hash='a'.repeat(40),other='b'.repeat(40);
 try{
  index.replaceSource([{hash,title:'Example'},{hash:other,title:'Example'}],'torbox-library');
  index.replaceSource([{hash:other,title:'Example'}],'torbox-library');
  assert.deepEqual(index.search('movie:tt123','Example',-1).map(x=>x.hash),[other]);
 }finally{index.close();}
});
test('owned files survive public cache failures and distinct same-name releases survive deduplication',async()=>{
 const index=new ReleaseIndex(),libraryIndex=new ReleaseIndex(),a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40);
 const file={id:0,name:'Example.2026.2160p.WEB-DL.mkv',size:10000000000};
 const own=[a,b].map(hash=>({hash,name:file.name,size:file.size,files:[file],download_finished:true,download_present:true}));
 index.import([{hash:c,title:file.name,media:['movie:tt123']}],'fixture');
 const engine=new DirectEngine({index,libraryIndex,userData:prefs,signingKey:'fixture',sources:{seed:{candidates:async()=>({source:'fixture',complete:false})},discovery:{candidates:async()=>({source:'fixture',complete:true})}},torbox:{listOwned:async()=>own,checkCached:async hashes=>{assert.deepEqual(hashes,[c]);throw Object.assign(Error('temporary outage'),{status:503});}},fetchImpl:async()=>new Response(JSON.stringify({meta:{name:'Example',releaseInfo:'2026'}}))});
 try{
  let now=0;engine.cache.now=()=>now;
  const result=await engine.search('movie','tt123','https://fixture.invalid');
  assert.equal(result.streams.length,2);assert.equal(result.metrics.partial,true);
  assert.equal(engine.cache.get('movie:tt123').streams.length,2);
  now=5001;assert.equal(engine.cache.get('movie:tt123'),undefined);
 }finally{index.close();libraryIndex.close();}
});

test('availability checking overlaps a slow discovery refresh without omitting newly discovered candidates',{timeout:3000},async()=>{
 const index=new ReleaseIndex(),libraryIndex=new ReleaseIndex(),a='1'.repeat(40),b='2'.repeat(40);
 const file={id:0,name:'Example.2026.1080p.WEB-DL.mkv',size:3000000000};
 const requestKey='movie:tt7654321';
 index.import([{hash:a,title:file.name,media:[requestKey]}],'fixture');
 let release;const gate=new Promise(resolve=>release=resolve);const checked=[];
 const engine=new DirectEngine({index,libraryIndex,userData:prefs,signingKey:'fixture',sources:{
  seed:{candidates:async()=>({source:'fixture'})},
  discovery:{candidates:async()=>{await gate;index.import([{hash:b,title:file.name,media:[requestKey]}],'fixture');return {source:'fixture'};}}
 },torbox:{listOwned:async()=>[],checkCached:async hashes=>{checked.push(...hashes);release();return new Map(hashes.map(hash=>[hash,{hash,files:[file]}]));}},fetchImpl:async()=>new Response(JSON.stringify({meta:{name:'Example',releaseInfo:'2026'}}))});
 try{
  const result=await engine.search('movie','tt7654321','https://fixture.invalid');
  assert.deepEqual(checked,[a,b]);assert.equal(result.streams.length,2);
 }finally{release();index.close();libraryIndex.close();}
});

test('valid subtitle hashes reach Stremio and identical profile copies collapse without filename guessing',async()=>{
 const index=new ReleaseIndex(),libraryIndex=new ReleaseIndex(),a='3'.repeat(40),b='4'.repeat(40),c='5'.repeat(40);
 const file={id:0,name:'Example.2026.1080p.WEB-DL.mkv',size:3000000000};
 const files=[a,b,c].map((hash,i)=>({hash,name:file.name,size:file.size,files:[{...file,opensubtitles_hash:i===2?'bad':'1234567890abcdef'}],download_finished:true,download_present:true}));
 const engine=new DirectEngine({index,libraryIndex,userData:prefs,signingKey:'fixture',sources:{seed:{candidates:async()=>({source:'fixture'})},discovery:{candidates:async()=>({source:'fixture'})}},torbox:{listOwned:async()=>files,checkCached:async()=>{throw Error('unexpected public check');}},fetchImpl:async()=>new Response(JSON.stringify({meta:{name:'Example',releaseInfo:'2026'}}))});
 try{
  const {streams}=await engine.search('movie','tt123','https://fixture.invalid');
  assert.equal(streams.length,2);
  const verified=streams.find(s=>s.behaviorHints.videoHash);
  assert.equal(verified.behaviorHints.videoHash,'1234567890abcdef');
  const token=engine.verify(verified.url.split('/play/')[1]);
  assert.equal(token.v,'1234567890abcdef');assert.equal(token.p,file.name);
  assert.equal(streams.filter(s=>!s.behaviorHints.videoHash).length,1);
 }finally{index.close();libraryIndex.close();}
});

test('matching duplicate copies recover before redirect but account errors never fail over',async()=>{
 const index=new ReleaseIndex(),libraryIndex=new ReleaseIndex(),a='3'.repeat(40),b='4'.repeat(40),c='5'.repeat(40);
 const file={id:0,name:'Example.2026.1080p.WEB-DL.mkv',size:3000000000,opensubtitles_hash:'1234567890abcdef'};
 const files=[a,b,c].map((hash,i)=>({hash,name:file.name,size:file.size,files:[{...file,...(i===2?{opensubtitles_hash:'fedcba0987654321'}:{})}],download_finished:true,download_present:true}));
 let failure='DOWNLOAD_NOT_CACHED';const calls=[];
 const engine=new DirectEngine({index,libraryIndex,userData:prefs,signingKey:'fixture',sources:{seed:{candidates:async()=>({source:'fixture'})},discovery:{candidates:async()=>({source:'fixture'})}},torbox:{listOwned:async()=>files,checkCached:async()=>{throw Error('unexpected public check');},playback:async hash=>{calls.push(hash);if(calls.length===1)throw Object.assign(Error(failure),{code:failure});return {url:'https://fixture.invalid/video'};}},fetchImpl:async()=>new Response(JSON.stringify({meta:{name:'Example',releaseInfo:'2026'}}))});
 try{
  const {streams}=await engine.search('movie','tt123','https://fixture.invalid');
  const stream=streams.find(s=>s.behaviorHints.videoHash===file.opensubtitles_hash);
  const token=stream.url.split('/play/')[1],p=engine.verify(token);
  assert.equal(p.alternatives.length,1);assert.equal(p.alternatives[0].v,p.v);
  assert.ok(!p.alternatives.some(x=>x.h===c));
  const target=await engine.playback(token);assert.equal(target.failover,true);
  assert.deepEqual(calls,[p.h,p.alternatives[0].h]);
  calls.length=0;failure='RATE_LIMIT_EXCEEDED';
  await assert.rejects(engine.playback(token),{code:failure});assert.deepEqual(calls,[p.h]);
  calls.length=0;failure='BAD_TOKEN';
  await assert.rejects(engine.playback(token),{code:failure});assert.deepEqual(calls,[p.h]);
  calls.length=0;failure='NO_LONGER_CACHED';
  const distinct=streams.find(s=>s!==stream).url.split('/play/')[1];
  await assert.rejects(engine.playback(distinct),{code:failure});assert.equal(calls.length,1);
 }finally{index.close();libraryIndex.close();}
});
