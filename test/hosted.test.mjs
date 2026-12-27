import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createHostedHandler} from '../src/hosted.mjs';
import {configurationCipher} from '../src/configuration.mjs';

const KEY_A='fixture-user-a-key-0123456789';
const KEY_B='fixture-user-b-key-9876543210';
const BAD_KEY='fixture-rejected-key-000000';
const shared='b'.repeat(40),ownedByA='c'.repeat(40);
const file={id:7,name:'Example.2026.IMAX.2160p.BluRay.REMUX.DV.HDR.mkv',short_name:'Example.2026.IMAX.2160p.BluRay.REMUX.DV.HDR.mkv',size:85005579251};
const fileA={id:9,name:'Example 2026 2160p WEB-DL DV HDR10+ DDP5.1 Atmos.mkv',short_name:'Example 2026 2160p WEB-DL DV HDR10+ DDP5.1 Atmos.mkv',size:30005579251};

function upstream(calls, playbackLink=()=> 'https://nexus-test.neur.tb-cdn.st/test-video.mkv') {
  return async(url,options={})=>{
    const u=new URL(url),auth=options.headers?.Authorization;
    calls.push({host:u.hostname,path:u.pathname,auth,method:options.method||'GET',query:u.search});
    const ok=data=>new Response(JSON.stringify({success:true,data}),{headers:{'Content-Type':'application/json'}});
    if(u.hostname==='v3-cinemeta.strem.io')return new Response(JSON.stringify({meta:{name:'Example',releaseInfo:'2026'}}));
    if(u.hostname==='api.knaben.org'){assert.equal(auth,undefined);return new Response(JSON.stringify({hits:[]}));}
    if(u.hostname==='stremthru.13377001.xyz'){assert.equal(auth,undefined);return new Response(JSON.stringify({channel:{items:[]}}));}
    if(u.hostname==='zileanfortheweebs.midnightignite.me') {
      assert.equal(auth,undefined,'no TorBox credential reaches the metadata seed');
      return new Response(JSON.stringify(u.searchParams.get('Resolution')==='2160p'?[{info_hash:shared,raw_title:file.name,imdb_id:'tt123',size:file.size}]:[]));
    }
    if(u.hostname!=='api.torbox.app')throw new Error('Unexpected upstream '+u.hostname);
    if(auth===`Bearer ${BAD_KEY}`)return new Response(JSON.stringify({success:false,error:'BAD_TOKEN',detail:'bad'}),{status:403});
    if(u.pathname.endsWith('/user/me'))return ok({plan:1});
    if(u.pathname.endsWith('/checkcached'))return ok({[shared]:{hash:shared,name:file.name,size:file.size,files:[file]},[ownedByA]:{hash:ownedByA,name:fileA.name,size:fileA.size,files:[fileA]}});
    if(u.pathname.endsWith('/mylist')) {
      const mine=auth===`Bearer ${KEY_A}`?[{id:12,hash:ownedByA,name:fileA.name,size:fileA.size,files:[fileA]}]:[];
      return ok(u.searchParams.get('id')?mine[0]:[...mine,{id:11,hash:shared,name:file.name,size:file.size,files:[file]}]);
    }
    if(u.pathname.endsWith('/requestdl'))return ok(playbackLink());
    throw new Error('Unexpected TorBox route '+u.pathname);
  };
}

test('hosted addon: blank page, per-account encrypted links, isolated libraries, no stored key',async()=>{
  const calls=[];
  let cdn='https://nexus-test.neur.tb-cdn.st/test-video.mkv';
  const userData=JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url),'utf8'));
  const logs=[];const log=console.log;console.log=(...a)=>logs.push(a.join(' '));
  const server=createServer(createHostedHandler({secret:randomBytes(32).toString('base64url'),fetchImpl:upstream(calls,()=>cdn),userData}));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}`;
  const configure=async apiKey=>fetch(base+'/api/configure',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({apiKey})});
  try {
    const page=await fetch(base+'/configure');const html=await page.text();
    assert.equal(page.status,200);assert.match(page.headers.get('content-security-policy'),/script-src 'self'/);
    assert.ok(!/value=/.test(html.match(/<input id="apiKey"[^>]*>/)[0]),'API key field starts empty');

    const blank=await (await fetch(base+'/manifest.json')).json();
    assert.equal(blank.behaviorHints.configurationRequired,true);

    const rejected=await configure(BAD_KEY);assert.equal(rejected.status,400);
    assert.equal((await rejected.json()).error.code,'TORBOX_REJECTED_KEY');

    const linkA=(await (await configure(KEY_A)).json()).manifestUrl;
    const linkB=(await (await configure(KEY_B)).json()).manifestUrl;
    for(const link of [linkA,linkB]) {
      assert.match(link,/^http:\/\/127\.0\.0\.1:\d+\/v1\.[A-Za-z0-9_-]+\/manifest\.json$/);
      assert.ok(!link.includes(KEY_A)&&!link.includes(KEY_B),'link never carries the plain key');
    }
    const baseA=linkA.replace(/\/manifest\.json$/,''),baseB=linkB.replace(/\/manifest\.json$/,'');

    const manifestA=await (await fetch(linkA)).json();
    assert.equal(manifestA.behaviorHints.configurationRequired,false);assert.ok(manifestA.resources[0].idPrefixes.includes('tt'));assert.ok(manifestA.resources[0].idPrefixes.includes('kitsu:'));
    const logo=await fetch(manifestA.logo);assert.equal(logo.status,200);assert.equal(logo.headers.get('content-type'),'image/png');
    assert.equal(Buffer.from(await logo.arrayBuffer()).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    for(const path of ['/src/hosted.mjs','/deployment/preferences.json','/data/hosted-secret.private.json','/.vercel/project.json'])assert.equal((await fetch(base+path)).status,404);
    const tampered=baseA.slice(0,-4)+(baseA.endsWith('AAAA')?'BBBB':'AAAA');
    assert.equal((await fetch(tampered+'/manifest.json')).status,404);

    const streamsA=(await (await fetch(baseA+'/stream/movie/tt123.json')).json()).streams;
    const streamsB=(await (await fetch(baseB+'/stream/movie/tt123.json')).json()).streams;
    assert.equal(streamsA.length,2,'account A sees the public release and its own library item');
    assert.equal(streamsB.length,1,'account B never sees account A\'s library');
    assert.ok(streamsA.every(s=>s.url.startsWith(baseA+'/play/')));
    assert.match(streamsA[0].name,/^★ 4K$/);
    assert.equal(streamsA[0].behaviorHints.videoSize,fileA.size,'recommended feasible stream must be first');
    assert.equal(streamsA.filter(s=>s.name.startsWith('★ ')).length,1);
    assert.match(streamsB[0].name,/^★ 4K$/);

    const torboxAuth=new Set(calls.filter(c=>c.host==='api.torbox.app').map(c=>c.auth));
    assert.deepEqual([...torboxAuth].sort(),[`Bearer ${BAD_KEY}`,`Bearer ${KEY_A}`,`Bearer ${KEY_B}`].sort());

    // Different profiles for the same account must not reuse a cached result.
    const profileLink=async prefs=>(await (await fetch(base+'/api/configure',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({apiKey:KEY_A,...prefs})})).json()).manifestUrl;
    const detailedLink=await profileLink({cardStyle:'detailed'});
    const movie=async link=>(await (await fetch(link.replace('/manifest.json','/stream/movie/tt123.json'))).json()).streams;
    const detailed=await movie(detailedLink);
    assert.deepEqual(detailed.map(s=>s.behaviorHints),streamsA.map(s=>s.behaviorHints));
    assert.match(detailed[0].description,/5\.1/);
    assert.doesNotMatch(streamsA[0].description,/5\.1/);
    assert.deepEqual(await movie(linkA),streamsA);
    const strictLink=await profileLink({languageMode:'strict'});
    const strictStreams=(await (await fetch(strictLink.replace('/manifest.json','')+'/stream/movie/tt123.json')).json()).streams;
    assert.deepEqual(strictStreams,[],'strict preference does not reuse balanced cached results');
    const limitedLink=await profileLink({bandwidthMbps:100,hardBandwidthCap:true});
    const limitedStreams=(await (await fetch(limitedLink.replace('/manifest.json','')+'/stream/movie/tt123.json')).json()).streams;
    assert.equal(limitedStreams.length,1);
    assert.equal(limitedStreams[0].behaviorHints.videoSize,fileA.size);
    assert.doesNotMatch(limitedStreams[0].description,/Mbps/);
    assert.match(limitedStreams[0].description,/WEB-DL/);

    const tokenA=streamsA[0].url.split('/play/')[1];
    const beforeProbe=calls.length;
    assert.equal((await fetch(baseA+'/play/'+tokenA,{method:'HEAD',redirect:'manual'})).status,204);
    assert.equal(calls.length,beforeProbe,'HEAD playback probes perform no upstream work');
    const linkA2=(await (await configure(KEY_A)).json()).manifestUrl;
    const streamsA2=(await (await fetch(linkA2.replace('/manifest.json','')+'/stream/movie/tt123.json')).json()).streams;
    assert.ok(streamsA2.every(s=>s.url.startsWith(linkA2.replace('/manifest.json','')+'/play/')),'regenerated links never reuse another install URL from the response cache');
    const played=await fetch(baseA+'/play/'+tokenA,{redirect:'manual'});
    assert.equal(played.status,307);assert.match(played.headers.get('location'),/^https:\/\/nexus-test\.neur\.tb-cdn\.st\//);
    const beforeWarmProbe=calls.length;
    const warmProbe=await fetch(baseA+'/play/'+tokenA,{method:'HEAD',redirect:'manual'});
    assert.equal(warmProbe.status,307);assert.equal(warmProbe.headers.get('location'),played.headers.get('location'));
    assert.equal(calls.length,beforeWarmProbe,'warm HEAD must perform no upstream work');
    const beforeRepeat=calls.length;
    const repeat=await fetch(baseA+'/play/'+tokenA,{redirect:'manual'});
    assert.equal(repeat.status,307);assert.equal(repeat.headers.get('location'),cdn);
    assert.equal(calls.length,beforeRepeat,'repeat playback reuses a short-lived link');
    assert.equal((await fetch(baseB+'/play/'+tokenA,{redirect:'manual'})).status,403,'a play link only works under its own account');
    assert.ok(!calls.some(c=>c.path.includes('createtorrent')),'library and owned items never trigger an add');

    const unsupported=await fetch(baseA+'/stream/series/not-an-id.json');
    assert.equal(unsupported.status,200);assert.deepEqual((await unsupported.json()).streams,[]);

    const logged=logs.join('\n');
    for(const secret of [KEY_A,KEY_B,BAD_KEY,baseA.split('/').pop(),baseB.split('/').pop()])assert.ok(!logged.includes(secret),'logs never contain keys or links');
  } finally {console.log=log;server.close();await once(server,'close');}
});

test('configuration validates origin, body size, JSON type and bounds repeated attempts',async()=>{
  const calls=[];const server=createServer(createHostedHandler({secret:randomBytes(32).toString('base64url'),fetchImpl:upstream(calls)}));
  server.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}`;
  const post=(body,headers={})=>fetch(base+'/api/configure',{method:'POST',headers:{'Content-Type':'application/json',...headers},body});
  try{
    assert.equal((await post(JSON.stringify({apiKey:KEY_A}),{Origin:'https://wrong.example'})).status,403);
    assert.equal((await post('{}',{'Content-Type':'text/plain'})).status,415);
    assert.equal((await post(JSON.stringify({apiKey:KEY_A,extra:'x'.repeat(9000)}))).status,413);
    assert.equal((await post('{}')).status,400);
    assert.equal(calls.length,0,'invalid configuration is rejected before TorBox');
    for(let n=0;n<12;n++)await post('{}');
    assert.equal((await post('{}')).status,429);
  }finally{server.close();await once(server,'close');}
});

test('Stremio configure retains both keys and preferences without revealing credentials',async()=>{
  const secret=randomBytes(32).toString('base64url'),cipher=configurationCipher(secret),calls=[];
  const server=createServer(createHostedHandler({secret,fetchImpl:upstream(calls)}));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}`,tmdbKey='fixture-tmdb-key-0123456789';
  const original={apiKey:KEY_A,tmdbKey,languageMode:'strict',bandwidthMbps:321,hardBandwidthCap:true,deviceProfile:'hdr10',cardStyle:'detailed'};
  const token=cipher.seal(original),path='/'+token+'/configure';
  const post=(body,at=path,headers={})=>fetch(base+at,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const open=async response=>{
    assert.equal(response.status,200);
    return cipher.open(new URL((await response.json()).manifestUrl).pathname.split('/')[1]);
  };
  try{
    const page=await fetch(base+path,{redirect:'manual'}),html=await page.text();
    assert.equal(page.status,200);assert.equal(page.headers.get('cache-control'),'no-store');
    assert.equal(page.headers.get('referrer-policy'),'no-referrer');
    assert.match(html,/value="detailed" selected/);
    assert.match(html,/data-editing="true"/);assert.match(html,/value="strict" selected/);assert.match(html,/value="hdr10" selected/);
    assert.match(html,/type="number" value="321"/);assert.match(html,/name="hardBandwidthCap" checked/);
    assert.doesNotMatch(html,/name="apiKey"[^>]* required/);
    assert.ok(!html.includes(KEY_A)&&!html.includes(tmdbKey));
    assert.match(html,/<input id="apiKey"[^>]*placeholder="••••••••••••••••"/);
    assert.match(html,/<input id="tmdbKey"[^>]*placeholder="••••••••••••••••"/);
    assert.doesNotMatch(html,/<input id="apiKey"[^>]*value=/);
    assert.doesNotMatch(html,/<input id="tmdbKey"[^>]*value=/);
    const noTmdb=await (await fetch(base+'/'+cipher.seal({apiKey:KEY_A})+'/configure')).text();
    assert.match(noTmdb,/value="simple" selected/);
    assert.equal((await post({cardStyle:'invalid'})).status,400);
    const simple=await open(await post({cardStyle:'simple'}));
    assert.equal(simple.cardStyle??'simple','simple');
    assert.equal(simple.deviceProfile,'hdr10');
    assert.match(noTmdb,/<input id="tmdbKey"[^>]*placeholder="Optional TMDB API key"/);
    assert.deepEqual(await open(await post({apiKey:'',tmdbKey:'',bandwidthMbps:250})),{...original,bandwidthMbps:250});
    assert.deepEqual(await open(await post({apiKey:KEY_B,clearTmdbKey:true})),{...original,apiKey:KEY_B,tmdbKey:undefined});
    assert.equal((await post({},path,{Origin:'https://wrong.example'})).status,403);
    const bad=token.slice(0,-5)+'AAAAA';
    assert.equal((await fetch(base+'/'+bad+'/configure')).status,404);
    assert.equal((await post({},'/'+bad+'/configure')).status,404);
    assert.equal((await post({apiKey:BAD_KEY})).status,400);
    assert.equal((await post({apiKey:''},'/api/configure')).status,400);
  }finally{server.close();await once(server,'close');}
});

test('forwarded headers cannot alter generated manifest origin; search HEAD is non-mutating',async()=>{
 const secret=randomBytes(32).toString('base64url'),cipher=configurationCipher(secret),calls=[];
 const server=createServer(createHostedHandler({secret,fetchImpl:upstream(calls)}));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 try{
  const manifest=await (await fetch(base+'/manifest.json',{headers:{'x-forwarded-host':'attacker.invalid','x-forwarded-proto':'https'}})).json();
  assert.equal(manifest.logo,base+'/logo.png');
  const link=base+'/'+cipher.seal({apiKey:KEY_A})+'/stream/movie/tt123.json';
  const probe=await fetch(link,{method:'HEAD'});assert.equal(probe.status,204);assert.equal(calls.length,0);
 }finally{server.close();await once(server,'close');}
});
test('search rate limits are shared across configurations for the same account',async()=>{
 const secret=randomBytes(32).toString('base64url'),cipher=configurationCipher(secret),calls=[];
 const server=createServer(createHostedHandler({secret,fetchImpl:upstream(calls)}));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 const link=config=>base+'/'+cipher.seal(config)+'/stream/movie/not-an-id.json';
 try{
  const a=link({apiKey:KEY_A}),b=link({apiKey:KEY_A,deviceProfile:'hdr10',tmdbKey:'fixture-tmdb-key-0123456789'});
  for(let i=0;i<120;i++)assert.equal((await fetch(i%2?a:b)).status,200);
  const limited=await fetch(b);assert.equal(limited.status,429);assert.equal(limited.headers.get('retry-after'),'60');
  assert.equal((await fetch(link({apiKey:KEY_B}))).status,200);assert.equal(calls.length,0);
 }finally{server.close();await once(server,'close');}
});

test('private diagnostics require a valid token and same origin, read only existing files, and enforce cooldown',async()=>{
 const secret=randomBytes(32).toString('base64url'),cipher=configurationCipher(secret),calls=[];
 const size=1048576,privateLink='https://fixture.tb-cdn.st/test.mkv?token=private-fixture-value';
 const server=createServer(createHostedHandler({secret,fetchImpl:async(url,options={})=>{
  const u=new URL(url);calls.push(u.pathname);
  if(u.pathname.endsWith('/mylist'))return new Response(JSON.stringify({success:true,data:[{id:1,hash:shared,download_finished:true,download_present:true,files:[{id:0,name:'test.mkv',size}]}]}));
  if(u.pathname.endsWith('/requestdl'))return new Response(JSON.stringify({success:true,data:privateLink}));
  assert.equal(u.href,privateLink);
  const [,a,b]=options.headers.Range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
  return new Response(new Uint8Array(b-a+1),{status:206,headers:{'Content-Range':'bytes '+a+'-'+b+'/'+size}});
 }}));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port,token=cipher.seal({apiKey:KEY_A}),url=base+'/'+token+'/diagnostics';
 const post=(u=url,origin=base)=>fetch(u,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'});
 try{
  assert.equal((await post(url,'https://attacker.invalid')).status,403);
  assert.equal((await fetch(url)).status,404);assert.equal(calls.length,0);
  const page=await (await fetch(base+'/'+token+'/configure')).text();
  assert.match(page,/id="diagnosticPanel" class="result">/);
  const first=await post();assert.equal(first.status,200);
  const report=await first.json();assert.equal(report.ok,true);assert.equal(report.bytesRead,131072);
  assert.ok(!JSON.stringify(report).includes(privateLink));assert.equal(calls.length,4);
  assert.equal((await post()).status,429);assert.equal(calls.length,4);
  const other=base+'/'+cipher.seal({apiKey:KEY_A,deviceProfile:'web'})+'/diagnostics';
  assert.equal((await post(other)).status,429);assert.equal(calls.length,4);
 }finally{server.close();await once(server,'close');}
});
