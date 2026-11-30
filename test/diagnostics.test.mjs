import test from 'node:test';
import assert from 'node:assert/strict';
import {TorBox} from '../src/torbox.mjs';
import {diagnoseOwned,probeRange} from '../src/diagnostics.mjs';

const SIZE=1024*1024,LINK='https://fixture.tb-cdn.st/video.mkv?token=fixture-private';
const json=data=>new Response(JSON.stringify({success:true,data}));
const file={id:0,name:'Example.mkv',size:SIZE};
const item={id:1,hash:'a'.repeat(40),download_finished:true,download_present:true,files:[file]};

test('diagnostics verifies two exact ranges without touching download creation or exposing private links',async()=>{
 const calls=[];
 const api=new TorBox({apiKey:'fixture-private',fetchImpl:async(url,opts)=>{
  const u=new URL(url);
  calls.push({host:u.host,path:u.pathname,range:opts.headers?.Range});
  if(u.pathname.endsWith('/mylist'))return json([item]);
  if(u.pathname.endsWith('/requestdl')){assert.equal(u.searchParams.get('file_id'),'0');assert.equal(u.searchParams.has('user_ip'),false);return json(LINK);}
  assert.equal(u.href,LINK);assert.equal(opts.redirect,'error');assert.equal(opts.headers.Authorization,undefined);
  const [,a,b]=opts.headers.Range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
  const bytes=new Uint8Array(b-a+1);
  return new Response(bytes,{status:206,headers:{'Content-Range':'bytes '+a+'-'+b+'/'+SIZE,'Content-Length':String(bytes.length)}});
 }});
 const report=await diagnoseOwned(api);
 assert.equal(report.ok,true);assert.equal(report.bytesRead,131072);
 assert.deepEqual(calls.slice(2).map(x=>x.range),['bytes=0-65535','bytes=983040-1048575']);
 assert.deepEqual(report.checks.map(c=>c.name),['account-library','completed-video','playback-link','first-range','seek-range']);
 assert.ok(!JSON.stringify(report).includes('fixture-private'));
 assert.ok(!JSON.stringify(report).includes('Example.mkv'));
 assert.equal(calls.length,4);
});
test('diagnostics refuses unfinished and absent library files',async()=>{
 let requests=0;
 const api=new TorBox({apiKey:'fixture-private',fetchImpl:async()=>{requests++;return json([{...item,download_finished:false}]);}});
 const report=await diagnoseOwned(api);assert.equal(report.ok,false);
 assert.equal(report.checks.at(-1).code,'NO_COMPLETED_VIDEO');assert.equal(requests,1);
});
test('range probe refuses whole-file responses, wrong ranges, truncated bytes and foreign domains',async()=>{
 let cancelled=false;
 const whole=new ReadableStream({cancel(){cancelled=true;}});
 await assert.rejects(probeRange(async()=>new Response(whole,{status:200}),LINK,0,64,SIZE),{code:'CDN_RANGE_REJECTED'});
 assert.equal(cancelled,true);
 await assert.rejects(probeRange(async()=>new Response(new Uint8Array(64),{status:206,headers:{'Content-Range':'bytes 1-64/'+SIZE}}),LINK,0,64,SIZE),{code:'CDN_RANGE_MISMATCH'});
 await assert.rejects(probeRange(async()=>new Response(new Uint8Array(16),{status:206,headers:{'Content-Range':'bytes 0-63/'+SIZE}}),LINK,0,64,SIZE),{code:'CDN_LENGTH_MISMATCH'});
 await assert.rejects(probeRange(async()=>new Response(new Uint8Array(65),{status:206,headers:{'Content-Range':'bytes 0-63/'+SIZE}}),LINK,0,64,SIZE),{code:'CDN_LENGTH_MISMATCH'});
 await assert.rejects(probeRange(async()=>{throw Error('should never fetch');},'https://tb-cdn.st.evil.invalid/video',0,64,SIZE),{code:'BAD_PLAYBACK_LINK'});
});
