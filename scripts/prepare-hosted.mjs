// Builds deployment/source.zip, the AGPL-3.0 corresponding source served at /source.zip.
// It is exactly the committed tree (git archive), so commit before deploying.
// No account data is involved: the hosted service only knows TORBOX_DIRECT_SECRET and
// each user's TorBox key lives encrypted inside their own install link.
import {execFileSync} from 'node:child_process';
import {mkdirSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

const root=resolve(import.meta.dirname,'..');
const archive=resolve(root,'deployment/source.zip');
// A hosted checkout can contain a .git placeholder but no usable repository.
let hasGit=false;
try { hasGit=execFileSync('git',['rev-parse','--is-inside-work-tree'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()==='true'; } catch {}
if(!hasGit) {
  if(!existsSync(archive)) {
    const sha=process.env.VERCEL_GIT_COMMIT_SHA;
    if(!/^[a-f0-9]{40}$/.test(sha||'')) throw new Error('Missing committed source archive and Git commit SHA.');
    const response=await fetch('https://codeload.github.com/jjbell150/torbox-direct/zip/'+sha);
    if(!response.ok) throw new Error('Unable to retrieve committed source archive: '+response.status);
    mkdirSync(resolve(root,'deployment'),{recursive:true});
    writeFileSync(archive,Buffer.from(await response.arrayBuffer()));
  }
  console.log('Using corresponding committed source archive.');
  process.exit(0);
}
const dirty=execFileSync('git',['status','--porcelain','--untracked-files=no'],{cwd:root,encoding:'utf8'}).trim();
if(dirty)throw new Error('Commit your changes first: /source.zip must match the deployed code.');
mkdirSync(resolve(root,'deployment'),{recursive:true});
rmSync(resolve(root,'deployment/source.zip'),{force:true});
execFileSync('git',['archive','--format=zip','-o','deployment/source.zip','HEAD'],{cwd:root});
const commit=execFileSync('git',['rev-parse','--short','HEAD'],{cwd:root,encoding:'utf8'}).trim();
console.log(JSON.stringify({sourceArchive:'deployment/source.zip',commit}));
