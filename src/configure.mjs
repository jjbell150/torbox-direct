export const configureScript=`
const form=document.querySelector('form'),status=document.querySelector('#status');
const output=document.querySelector('#result'),manifest=document.querySelector('#manifest');
const submit=document.querySelector('#generate');
const styleSelect=form.elements.cardStyle;
const updateExample=()=>{document.querySelector('#technicalExample').hidden=styleSelect.value!=='detailed';};
styleSelect.addEventListener('change',updateExample);
updateExample();
const editing=()=>form.dataset.editing==='true';
const diagnosticPanel=document.querySelector('#diagnosticPanel'),diagnosticButton=document.querySelector('#diagnosticButton'),diagnosticStatus=document.querySelector('#diagnosticStatus');
form.addEventListener('submit',async event=>{
  event.preventDefault();submit.disabled=true;output.hidden=true;manifest.value='';status.textContent='Saving your configuration…';
  try{
    const response=await fetch(editing()?location.pathname:'/api/configure',{method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',body:JSON.stringify({apiKey:form.elements.apiKey.value.trim(),tmdbKey:form.elements.tmdbKey.value.trim(),clearTmdbKey:form.elements.clearTmdbKey.checked,cardStyle:form.elements.cardStyle.value,languageMode:form.elements.languageMode.value,bandwidthMbps:Number(form.elements.bandwidthMbps.value),hardBandwidthCap:form.elements.hardBandwidthCap.checked,deviceProfile:form.elements.deviceProfile.value})});
    const data=await response.json();
    if(!response.ok)throw new Error(data.error?.message||'Could not create your link. Try again.');
    form.elements.apiKey.value='';form.elements.tmdbKey.value='';form.elements.clearTmdbKey.checked=false;form.dataset.editing='true';form.elements.apiKey.required=false;form.elements.apiKey.placeholder='••••••••••••••••';form.elements.tmdbKey.placeholder=data.hasTmdbKey?'••••••••••••••••':'Optional TMDB API key';document.querySelector('#removeTmdb').hidden=!data.hasTmdbKey;submit.textContent='Save configuration';history.replaceState(null,'',new URL(data.manifestUrl).pathname.replace(/manifest\\.json$/, 'configure'));manifest.value=data.manifestUrl;output.hidden=false;status.textContent='Saved. Select Install in Stremio to apply the updated configuration.';
    document.querySelector('#install').href=data.manifestUrl.replace(/^https?:/, 'stremio:');
    diagnosticPanel.hidden=false;manifest.focus();manifest.select();
  }catch(error){status.textContent=error.message||'Could not connect. Try again.';}
  finally{submit.disabled=false;}
});
document.querySelector('#copy').addEventListener('click',async()=>{
  try{await navigator.clipboard.writeText(manifest.value);status.textContent='Copied. Paste this URL into Stremio or Nuvio.';}
  catch{manifest.focus();manifest.select();status.textContent='Select and copy the link, then paste it into Nuvio.';}
});
diagnosticButton.addEventListener('click',async()=>{
  if(!editing())return;
  diagnosticButton.disabled=true;diagnosticStatus.textContent='Checking an existing completed library video…';
  try{
    const response=await fetch(location.pathname.replace(/configure$/, 'diagnostics'),{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:'{}'});
    const report=await response.json();
    if(!response.ok)throw new Error(report.error?.message||'Diagnostic unavailable.');
    const labels={'account-library':'Account library','completed-video':'Completed video','playback-link':'Playback link','first-range':'First bytes','seek-range':'Seek to end'};
    diagnosticStatus.textContent=report.checks.map(c=>(c.ok?'PASS: ':'FAIL: ')+(labels[c.name]||c.name)+(c.code?' ('+c.code+')':'')).join(' | ')+(report.ok?' · 128 KiB verified.':'');
  }catch(error){diagnosticStatus.textContent=error.message||'Diagnostic unavailable.';}
  finally{diagnosticButton.disabled=false;}
});
`;

export const configureHTML=`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#0c1013"><link rel="icon" type="image/svg+xml" href="/logo.svg"><link rel="alternate icon" type="image/png" sizes="512x512" href="/logo.png"><link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"><title>TorBox Direct · Configure</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100svh;background:#0c1013;color:#e9edef;font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif;display:grid;place-items:center;padding:48px 20px;background-image:radial-gradient(ellipse at 15% 0%,#18322b 0,transparent 55%)}main{width:100%;max-width:620px}.eyebrow{color:#86d6b4;letter-spacing:.18em;font-size:12px;text-transform:uppercase;font-weight:700}h1{font-size:clamp(36px,7vw,52px);letter-spacing:-.045em;line-height:1.1;margin:16px 0}p{color:#a8b2b9;margin:14px 0}.tags{display:flex;flex-wrap:wrap;gap:8px;margin:24px 0 30px}.tags span{border:1px solid #35433e;border-radius:100px;color:#c4d6cb;padding:4px 12px;font-size:12px}form,.result{background:#141b20;border:1px solid #2b373e;border-radius:20px;padding:28px}label{display:block;font-size:14px;font-weight:600;margin-bottom:9px}input,select{width:100%;min-width:0;border:1px solid #3b4a52;border-radius:10px;background:#0d1317;color:#ecf2ef;padding:14px;font:inherit}input[type=checkbox]{width:auto;margin-right:8px;accent-color:#94e3bd}select{margin-bottom:8px}input:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid #85e3b8;outline-offset:3px}small{display:block;color:#a8b2b9;font-size:12px;margin:8px 0 24px}a{color:#a0e6c4}button,.install{display:inline-block;border:0;border-radius:10px;padding:13px 18px;background:#94e3bd;color:#10271c;font:600 14px/1.4 system-ui;cursor:pointer;text-align:center;text-decoration:none}button:disabled{opacity:.55;cursor:wait}#generate{width:100%;margin-top:24px}details{margin-top:4px}summary{font-size:13px;color:#b5c6bd;cursor:pointer}details label{margin-top:18px}.result{margin-top:20px}.result p{font-size:13px}.result h2{font-size:20px;letter-spacing:-.02em;margin:0 0 18px}.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px}.install{background:transparent;color:#b5c9c0;border:1px solid #46574e}#manifest{font:12px/1.6 ui-monospace,monospace}#status{min-height:26px;font-size:14px;color:#c1e5d2;margin:16px 0}.privacy{font-size:12px;max-width:550px}footer{margin-top:32px;font-size:12px;color:#789087}footer a{color:inherit}[hidden]{display:none!important}@media(max-width:440px){body{padding:32px 16px}form,.result{padding:22px}.actions>*{width:100%}}
main,form{min-width:0}.card-example{display:flex;align-items:center;gap:16px;padding:14px;background:#202c32;border-radius:10px;font-size:14px;line-height:1.5}.card-example strong{color:#94e3bd;white-space:nowrap;font-size:17px}#technicalExample{color:#bbc7ce;font-size:13px}
</style></head><body><main>
<img src="/logo.png" alt="TorBox Direct" width="76" height="76" style="display:block;margin-bottom:24px;border-radius:18px"><div class="eyebrow">Nuvio & Stremio addon</div><h1>TorBox Direct</h1><p>Your cached streams. Your own TorBox account.</p>
<div class="tags"><span>Cached only</span><span>4K · Dolby Vision · IMAX preferred</span><span>Your stream card style</span></div>
<form autocomplete="off" data-editing="false"><label for="apiKey">TorBox API key</label><input id="apiKey" name="apiKey" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" minlength="16" maxlength="256" required placeholder="Enter your own API key"><small>Leave the saved dots untouched to retain your key, or enter a replacement. Find your key in <a href="https://torbox.app/settings" target="_blank" rel="noreferrer">TorBox settings</a>.</small>
<details><summary>Optional: TMDB key for additional ID mapping coverage</summary><label for="tmdbKey">TMDB API key</label><input id="tmdbKey" name="tmdbKey" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" minlength="16" maxlength="256"><small>Public ID mapping works without this; your key can improve coverage for unmapped TMDB IDs.</small><label id="removeTmdb" hidden><input type="checkbox" name="clearTmdbKey">Remove saved TMDB key</label></details>
<label for="cardStyle">Stream cards</label>
<select id="cardStyle" name="cardStyle" aria-describedby="styleHelp">
<option value="simple">Simple</option><option value="detailed">Detailed</option>
</select>
<div class="card-example" aria-label="Example stream" aria-live="polite"><strong>★ 4K</strong><div>English · 8.53 GB<br>WEB-DL · DV · HDR10 · Atmos<div id="technicalExample">HEVC · EAC3 5.1 · 10-bit · GROUP</div></div></div>
<small id="styleHelp">★ marks the recommended stream. DV means Dolby Vision. Detailed adds codecs, channels and release group when available.</small>
<label for="languageMode">Audio preference</label><select id="languageMode" name="languageMode"><option value="balanced">English first · allow unverified fallback</option><option value="strict">Explicit English only</option><option value="original">English or original audio</option></select><small>Filename labels are estimates, not verified audio tracks. Strict mode may hide valid unlabelled releases.</small>
<details><summary>Optional: playback device compatibility</summary><label for="deviceProfile">Recommend for</label><select id="deviceProfile" name="deviceProfile"><option value="auto">Default · no device restrictions</option><option value="modern">Modern 4K device · HEVC / Dolby Vision</option><option value="hdr10">4K HDR10 television · no Dolby Vision</option><option value="sdr">SDR display</option><option value="legacy">Older 1080p device · H.264</option><option value="web">Browser · MP4 / H.264 preferred</option></select><small>Adjusts recommendations using release labels. Other streams remain selectable; actual hardware support varies.</small></details>
<label for="bandwidthMbps">Sustained TorBox speed (Mbps)</label><input id="bandwidthMbps" name="bandwidthMbps" type="number" value="100" min="0" max="10000" step="1" required><small>0 disables size-based ranking. Uses 60% of your measured speed as an average-bitrate budget; large files stay available unless the cap is enabled.</small>
<label><input type="checkbox" name="hardBandwidthCap">Hide files above the estimated bandwidth budget</label>
<button id="generate" type="submit">Generate private manifest URL</button></form>
<div id="status" role="status" aria-live="polite"></div>
<section id="result" class="result" hidden><h2>Add to Stremio or Nuvio</h2><label for="manifest">Private manifest URL</label><input id="manifest" readonly autocomplete="off" spellcheck="false"><div class="actions"><button id="copy" type="button">Copy manifest URL</button><a id="install" class="install">Install in Stremio</a></div><p>Paste the copied URL into Nuvio’s addon URL field. <strong>Treat this link like your TorBox API key.</strong> TorBox’s own download links contain your API key, so anyone who has this link can play through your account and read the key from a playback redirect.</p></section>
<section id="diagnosticPanel" class="result" hidden><h2>Playback diagnostics</h2><p>Check a completed video already in your TorBox library. Reads 128 KiB from the CDN when successful; never adds a download. This tests the hosting server's connection, not your home's speed or decoder.</p><button id="diagnosticButton" type="button">Test playback connection</button><p id="diagnosticStatus" role="status" aria-live="polite"></p></section>
<p class="privacy">New installations start empty. Existing installations retain credentials and preferences; leave saved key fields blank to keep them. Your key is encrypted into your private link, not stored in a database, file or browser storage. The server decrypts your link only while answering your own requests, so you are trusting whoever runs this instance, as with any hosted addon. If a link leaks, regenerate your TorBox API key: every old link stops working.</p>
<footer>Release metadata index → direct TorBox cache checks → TorBox playback. <a href="/source.zip">Source · AGPL-3.0</a></footer>
</main><script src="/configure.js?v=5" defer></script></body></html>`;

// Only validated enum, integer and boolean preferences enter the HTML. Never render raw keys.
export function renderConfiguration(config) {
  if(!config)return configureHTML;
  return configureHTML.replace('data-editing="false"','data-editing="true"')
    .replace('id="diagnosticPanel" class="result" hidden','id="diagnosticPanel" class="result"')
    .replace('required placeholder="Enter your own API key"','placeholder="••••••••••••••••"')
    .replace('id="tmdbKey" name="tmdbKey"','id="tmdbKey" name="tmdbKey" placeholder="'+(config.tmdbKey?'••••••••••••••••':'Optional TMDB API key')+'"')
    .replace('id="removeTmdb" hidden',config.tmdbKey?'id="removeTmdb"':'id="removeTmdb" hidden')
    .replace('value="'+(config.cardStyle||'simple')+'"','value="'+(config.cardStyle||'simple')+'" selected')
    .replace('value="'+config.languageMode+'"','value="'+config.languageMode+'" selected')
    .replace('value="'+(config.deviceProfile||'auto')+'"','value="'+(config.deviceProfile||'auto')+'" selected')
    .replace('type="number" value="100"','type="number" value="'+config.bandwidthMbps+'"')
    .replace('name="hardBandwidthCap"','name="hardBandwidthCap"'+(config.hardBandwidthCap?' checked':''))
    .replace('Generate private manifest URL','Save configuration');
}
