import {TorBoxError,validatePlaybackUrl} from './torbox.mjs';

const SAMPLE=64*1024;
const TIMEOUT=7000;

// Only test provider-issued, validated links. Never follow an arbitrary redirect,
// retain video bytes, or download an entire file if the CDN ignores Range.
export async function probeRange(fetchImpl,link,start,length,total) {
  const url=validatePlaybackUrl(link);
  const end=start+length-1;
  const begin=performance.now();
  let response;
  try{
    response=await fetchImpl(url,{method:'GET',headers:{Range:'bytes='+start+'-'+end,'Accept-Encoding':'identity'},redirect:'error',signal:AbortSignal.timeout(TIMEOUT)});
  }catch{throw new TorBoxError('CDN_UNREACHABLE','The CDN did not answer the range request',502);}
  const reject=async(code,message)=>{
    try{await response.body?.cancel();}catch{}
    throw new TorBoxError(code,message,502);
  };
  if(response.status!==206)return reject('CDN_RANGE_REJECTED','The CDN did not return a partial-content response (HTTP '+response.status+')');
  const range=response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
  if(!range||Number(range[1])!==start||Number(range[2])!==end||Number(range[3])!==total)return reject('CDN_RANGE_MISMATCH','The CDN returned a different byte range or file size');
  const declared=response.headers.get('content-length');
  if(declared!==null&&Number(declared)!==length)return reject('CDN_LENGTH_MISMATCH','The CDN returned an unexpected content length');
  if(!response.body)throw new TorBoxError('CDN_EMPTY_BODY','The CDN returned no video bytes',502);
  const reader=response.body.getReader();let bytes=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      bytes+=value.byteLength;
      if(bytes>length)throw new TorBoxError('CDN_LENGTH_MISMATCH','The CDN sent more bytes than requested',502);
    }
    if(bytes!==length)throw new TorBoxError('CDN_LENGTH_MISMATCH','The CDN returned a truncated range',502);
  }catch(error){
    if(error instanceof TorBoxError)throw error;
    throw new TorBoxError('CDN_READ_FAILED','The CDN response was interrupted',502);
  }finally{try{await reader.cancel();}catch{}reader.releaseLock();}
  return {bytes,milliseconds:Math.round(performance.now()-begin)};
}

// Explicit user-initiated diagnostic, not part of normal playback. Only inspect
// a small recent library page. No add, deletion, seeding, or public cache calls.
export async function diagnoseOwned(torbox) {
  const report={scope:'server-to-cdn',checks:[]};
  const run=async(name,action)=>{
    const begin=performance.now();
    try{const value=await action();report.checks.push({name,ok:true,milliseconds:Math.round(performance.now()-begin)});return value;}
    catch(error){report.checks.push({name,ok:false,code:error.code||'REQUEST_FAILED',milliseconds:Math.round(performance.now()-begin)});return null;}
  };
  const items=await run('account-library',()=>torbox.request('/torrents/mylist',{query:{limit:50,offset:0,bypass_cache:true},timeoutMs:8000}));
  if(!items)return {...report,ok:false};
  const pair=(Array.isArray(items)?items:[]).filter(item=>item?.download_finished===true&&item?.download_present===true&&Number.isInteger(item.id)&&Array.isArray(item.files)).flatMap(item=>item.files.filter(f=>Number.isInteger(f?.id)&&Number.isSafeInteger(Number(f.size))&&Number(f.size)>=SAMPLE*2&&/\.(mkv|mp4|m4v|avi|webm|mov|m2ts|ts)$/i.test(f.name||f.short_name||'')&&!/(?:^|[ /\\._-])(sample|trailer|featurette)(?:[ /\\._-]|$)/i.test(f.name||f.short_name||'')).map(file=>({item,file})))[0];
  if(!pair){report.checks.push({name:'completed-video',ok:false,code:'NO_COMPLETED_VIDEO'});return {...report,ok:false};}
  report.checks.push({name:'completed-video',ok:true});
  // Omit viewer IP: this probe runs on the hosting server, not the user's device.
  const target=await run('playback-link',()=>torbox._playLink(pair.item,pair.file));
  if(!target)return {...report,ok:false};
  const total=Number(pair.file.size);
  const first=await run('first-range',()=>probeRange(torbox.fetch,target.url,0,SAMPLE,total));
  if(!first)return {...report,ok:false};
  const last=await run('seek-range',()=>probeRange(torbox.fetch,target.url,total-SAMPLE,SAMPLE,total));
  return {...report,ok:Boolean(last),bytesRead:first.bytes+(last?.bytes||0)};
}
