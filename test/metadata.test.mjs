import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {Catalog,parseRequest} from '../src/catalog.mjs';
import {configurationCipher} from '../src/configuration.mjs';
import {DirectEngine} from '../src/engine.mjs';
import {ReleaseIndex} from '../src/index.mjs';

test('private configuration is randomized authenticated encryption and account signing is isolated',()=>{
  const cipher=configurationCipher(randomBytes(32).toString('base64url'));
  const a={apiKey:'account-a-fixture-123456789'},b={apiKey:'account-b-fixture-123456789'};
  const one=cipher.seal(a),two=cipher.seal(a);assert.notEqual(one,two);assert.deepEqual(cipher.open(one),{...a,tmdbKey:undefined,languageMode:'balanced',bandwidthMbps:100,hardBandwidthCap:false});
  assert.equal(cipher.accountId(cipher.open(one)),cipher.accountId(cipher.open(two)));
  assert.notEqual(cipher.signingKey(cipher.accountId(a)),cipher.signingKey(cipher.accountId(b)));
  const raw=Buffer.from(one.slice(3),'base64url');assert.ok(!raw.includes(Buffer.from(a.apiKey)));raw[14]^=1;
  assert.throws(()=>cipher.open('v1.'+raw.toString('base64url')),{code:'INVALID_CONFIGURATION_LINK'});
});

test('anime ID conversion maps the exact cour episode without anime torrent scrapers',async()=>{
  const catalog=new Catalog({}, {fetchImpl:()=>{throw new Error('no network needed for metadata crosswalk');}});
  const film=await catalog.resolve(parseRequest('movie','mal:164'));assert.equal(film.id,'tt0119698');assert.equal(film.type,'movie');
  const bebop=await catalog.resolve(parseRequest('series','kitsu:1:7'));assert.equal(bebop.id,'tt0213338');assert.equal(bebop.season,1);assert.equal(bebop.episode,7);
  const cour=await catalog.resolve(parseRequest('series','mal:38524:1'));assert.equal(cour.id,'tt2560140');assert.equal(cour.season,3);assert.equal(cour.episode,13);
  await assert.rejects(()=>catalog.resolve(parseRequest('series','kitsu:9999999999:1')),{code:'ID_NOT_MAPPED'});
  await assert.rejects(()=>catalog.resolve(parseRequest('series','mal:38524:2:1')),{code:'UNSUPPORTED_ID'});
  const inferno=await catalog.resolve(parseRequest('series','mal:16774:1'));assert.equal(inferno.id,'tt3498252');assert.equal(inferno.season,1);assert.equal(inferno.episode,1);
});

test('a release-index outage does not discard cached releases already known in the account',async()=>{
  const index=new ReleaseIndex(),libraryIndex=new ReleaseIndex(),hash='a'.repeat(40);
  const file={id:1,name:'Example.2026.2160p.BluRay.REMUX.mkv',size:10000};
  const userData=JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url),'utf8'));
  const engine=new DirectEngine({index,libraryIndex,userData,signingKey:'fixture',torbox:{listOwned:async()=>[{hash,name:file.name,size:10000}],checkCached:async hashes=>{assert.ok(hashes.includes(hash));return new Map([[hash,{hash,size:10000,files:[file]}]]);}},fetchImpl:async url=>{
    if(new URL(url).hostname==='v3-cinemeta.strem.io')return new Response(JSON.stringify({meta:{name:'Example',releaseInfo:'2026'}}));
    return new Response('{}',{status:503});
  }});
  try{const result=await engine.search('movie','tt123','https://fixture.example/private');assert.equal(result.streams.length,1);assert.equal(result.metrics.cache,'existing-index');}
  finally{index.close();libraryIndex.close();}
});

test('TMDB catalog IDs resolve without a second user key and remain distinct for movies and series',async()=>{
 const index=new ReleaseIndex(),calls=[];
 const catalog=new Catalog(index,{fetchImpl:async url=>{
  const u=new URL(url);calls.push(u);
  if(u.hostname==='query.wikidata.org'){
   const id=u.searchParams.get('query').includes('P4947')?'tt123':'tt456';
   return new Response(JSON.stringify({results:{bindings:[{imdb:{value:id}}]}}));
  }
  return new Response(JSON.stringify({meta:{name:'Example',releaseInfo:'2026'}}));
 }});
 try{
  assert.equal((await catalog.metadata(parseRequest('movie','tmdb:123'))).imdb,'tt123');
  assert.equal((await catalog.metadata(parseRequest('series','tmdb:123:1:1'))).imdb,'tt456');
  assert.equal(calls.filter(x=>x.hostname==='query.wikidata.org').length,2);
 }finally{index.close();}
});

test('next episode uses prior successful selection even on prefetched cache; binge groups are scoped',async()=>{
 const index=new ReleaseIndex(),libraryIndex=new ReleaseIndex(),otherLibrary=new ReleaseIndex();
 const hashes=['a'.repeat(40),'b'.repeat(40)];
 const groups=['GROUPA','GROUPB'];
 const size=900e6;
 const files=groups.map(group=>[1,2].map(ep=>({id:ep,name:'Example.S01E0'+ep+'.1080p.WEB-DL.English.HEVC-'+group+'.mkv',size})));
 for(let i=0;i<2;i++)index.import([{hash:hashes[i],title:'Example.S01.1080p.WEB-DL.English.HEVC-'+groups[i],size:size*2,media:['series:tt123:1:1','series:tt123:1:2']}],'fixture');
 let checks=0,fail=false;
 const torbox={listOwned:async()=>[],checkCached:async hs=>{checks++;return new Map(hs.map(h=>[h,{hash:h,size:size*2,files:files[hashes.indexOf(h)]}]));},playback:async()=>{if(fail)throw Error('failed');return {url:'https://example.invalid/video'};}};
 const create=(libraryIndex,signingKey)=>new DirectEngine({index,libraryIndex,signingKey,torbox,userData:{...JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url),'utf8')),languageMode:'balanced',bandwidthMbps:100},sources:{seed:{candidates:async()=>({source:'fixture'})},discovery:{candidates:async()=>({source:'fixture'})}},fetchImpl:async()=>new Response(JSON.stringify({meta:{name:'Example',releaseInfo:'2026',runtime:'45 min',videos:[{season:1,episode:1,runtime:'10 min'},{season:1,episode:2,runtime:'10 min'}]}}))});
 const engine=create(libraryIndex,'account-one'),other=create(otherLibrary,'account-two');
 const base='https://fixture.invalid/one',search=(e,ep)=>e.search('series','tt123:1:'+ep,base);
 try{
   const first=await search(engine,1),prefetch=await search(engine,2);
   assert.equal(first.streams.length,2);assert.equal(prefetch.streams.length,2);
   const initial=prefetch.streams[0].behaviorHints.bingeGroup;
   const alternate=first.streams.find(s=>s.behaviorHints.bingeGroup!==initial);
   assert.ok(alternate);assert.ok(prefetch.streams.some(s=>s.behaviorHints.bingeGroup===alternate.behaviorHints.bingeGroup));
   const token=alternate.url.split('/play/')[1];
   const before=checks;
   fail=true;await assert.rejects(engine.playback(token),/failed/);
   assert.equal((await search(engine,2)).streams[0].behaviorHints.bingeGroup,initial);
   fail=false;await engine.playback(token);
   const updated=await search(engine,2);
   assert.equal(updated.streams[0].behaviorHints.bingeGroup,alternate.behaviorHints.bingeGroup);
   assert.equal(updated.streams.filter(s=>s.name.includes('Recommended')).length,1);
   assert.equal(checks,before,'prefetched results are re-ranked without upstream checks');
   assert.equal(updated.metrics.cache,'response');
   assert.ok(!('choices' in updated)&&!('series' in updated));
   const separate=await search(other,2);
   assert.ok(separate.streams.every(s=>!updated.streams.some(t=>t.behaviorHints.bingeGroup===s.behaviorHints.bingeGroup)));
   await assert.rejects(other.playback(token),{code:'INVALID_LINK'});
 }finally{index.close();libraryIndex.close();otherLibrary.close();}
});
