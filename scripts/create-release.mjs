// From the repository being published: node <this file> inspect|create|release|assets|publish|verify.
// Only the two named projects and official GitHub endpoints are accepted. Never print credentials.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
const owner = 'yuexian7';
const pack = JSON.parse(await readFile('package.json', 'utf8'));
const dsh = pack.name === 'dsh-ir-connect';
const repo = dsh ? pack.name : pack.name === 'magpie-intelligent-routing' ? 'magpie-ir' : '';
const version = pack.version, tag = 'v' + version, mode = process.argv[2];
const preview = repo === 'magpie-ir' && /^\d+\.\d+\.\d+-preview\.[1-9]\d*$/.test(version);
const modes = preview ? ['inspect','snapshot','release','assets','publish','verify'] : ['inspect','create','release','assets','publish','verify'];
if (!repo || (!preview && !/^\d+\.\d+\.\d+$/.test(version)) || !modes.includes(mode)) throw Error('unexpected repository, version or action');
const api = 'https://api.github.com', path = '/repos/' + owner + '/' + repo;
const git = (...args) => execFileSync('git', args, { encoding:'utf8', stdio:['ignore','pipe','pipe'] }).trim();
const credential = execFileSync('git', ['credential','fill'], { input:'protocol=https\nhost=github.com\npath=' + owner + '/' + repo + '.git\n\n', encoding:'utf8', timeout:10000, stdio:['pipe','pipe','ignore'], env:{...process.env, GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'never'} });
const secret = credential.split(/\r?\n/).find(s => s.startsWith('password='))?.slice(9);
if (!secret) throw Error('no GitHub credential');
async function call(endpoint, {method='GET', json, bytes, type, missing=false}={}) {
  const url = new URL(endpoint, api);
  if (![api,'https://uploads.github.com'].includes(url.origin)) throw Error('unexpected API origin');
  const response = await fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(preview && bytes ? 480000 : 18000),headers:{Authorization:'Bearer '+secret,Accept:'application/vnd.github+json','User-Agent':'ir-plugin-publisher','X-GitHub-Api-Version':'2022-11-28',...(type||json?{'Content-Type':type||'application/json'}:{})},body:bytes|| (json ? JSON.stringify(json):undefined)});
  if (missing && response.status===404) return null;
  if (!response.ok) throw Error(method+' '+url.pathname+' HTTP '+response.status);
  return response.json();
}
const account=await call('/user'); if(account.login!==owner) throw Error('authenticated account is not repository owner');
const remote=await call(path,{missing:true});
if(mode==='inspect') {
  const latest=remote ? await call(path+'/releases/latest',{missing:true}) : null;
  console.log(JSON.stringify({account:owner,repo,exists:!!remote,private:remote?.private,push:remote?.permissions?.push,latest:latest?.tag_name ?? null}));
} else if(preview) {
  if(remote?.permissions?.push!==true || git('remote','get-url','origin')!=='https://github.com/'+owner+'/'+repo+'.git') throw Error('unexpected preview repository');
  const { publishPreview } = await import('./preview-release.mjs');
  await publishPreview({call,git,path,tag,version,mode,dir:process.argv[3]});
} else if(mode==='create') {
  if(!dsh || remote) throw Error('create only applies to a missing DSH repository');
  const ir=await call('/repos/'+owner+'/magpie-ir');
  const created=await call('/user/repos',{method:'POST',json:{name:repo,description:pack.description,private:ir.private,auto_init:false}});
  console.log(created.html_url, 'private='+created.private);
} else {
  if(remote?.permissions?.push!==true || git('remote','get-url','origin')!=='https://github.com/'+owner+'/'+repo+'.git') throw Error('unexpected push target');
  const head=git('rev-parse','HEAD'), tagged=git('rev-parse',tag+'^{commit}');
  const ref=await call(path+'/git/ref/tags/'+tag);
  // Lightweight and annotated tags both resolve to the pushed commit.
  const remoteCommit=ref.object.type==='tag' ? (await call('/repos/'+owner+'/'+repo+'/git/tags/'+ref.object.sha)).object?.sha : ref.object.sha;
  if(head!==tagged || remoteCommit!==head) throw Error('checks require a pushed tag pointing at local HEAD');
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  const bundle='dsh-ir-connect-'+version+'.tgz';
  const assets=dsh ? [bundle,bundle+'.sha256'] : [];
  const inspectAssets=async(rel,upload=false)=>{
    if (!dsh) return;
    const dir=process.argv[3]; if (!dir) throw Error('verified asset directory required');
    const report=JSON.parse(await readFile(join(dir,'verification.json'),'utf8'));
    if(!report.ok||!report.offlineInstall||!report.payloadMatchesSource||report.zeroRuntimeDependencies!==true||report.hostSdkResolution!==true||report.tarball!==bundle) throw Error('invalid package verification');
    const files=await call(path+'/releases/'+rel.id+'/assets');
    for(const name of assets){
      const data=await readFile(join(dir,name)), hash=sha(data);
      if(name===bundle && (hash!==report.sha256||data.length!==report.bytes))throw Error('package no longer matches verification');
      if(name!==bundle && !data.toString('utf8').trim().startsWith(report.sha256+' '))throw Error('checksum file mismatch');
      let asset=files.find(f=>f.name===name);
      if(!asset && upload){
        const url=new URL(rel.upload_url.split('{')[0]);if(url.origin!=='https://uploads.github.com'||url.pathname!==path+'/releases/'+rel.id+'/assets')throw Error('unexpected asset endpoint');
        url.searchParams.set('name',basename(name));asset=await call(url.href,{method:'POST',bytes:data,type:name===bundle?'application/gzip':'text/plain'});
      }
      if(!asset||asset.state!=='uploaded'||asset.size!==data.length||asset.digest!=='sha256:'+hash)throw Error('remote asset missing or mismatched: '+name);
      console.log(name,asset.digest);
    }
  };
  const list=await call(path+'/releases?per_page=40'); let rel=list.find(r=>r.tag_name===tag);
  if(mode==='release') {
    if(rel)throw Error('release already exists; inspect and resume without recreating');
    const notes=dsh && existsSync(join('releases',tag+'.md')) ? [(await readFile(join('releases',tag+'.md'),'utf8'))] : dsh ? ["由 dsh-upstream-auto-continue 改名并改造成 dsh-ir-connect（IR连接 / DIC），仓库、包名、标题一并更新。","保留原有「上游异常自动继续」（方案 B：named group / affinity / 静态 API provider / 显式 models / 一次性内存顺序）的全部行为、守卫与安全边界。","新增「指纹测试连通」：IR 确认连通后下发请求模型、思考档位与测试内容；DIC 在默认工作区开 3 个聊天模式会话执行，回答或错误原因分开回报；多轮在同一会话继续；全部结束后由 IR 通知，DIC 直接归档三个会话。","DIC 上报 DSH 模型目录与思考档位（/v1/fp/catalog），页面可直接选择；测试内容 slots[].prompt 与测试结果 results[].text/error 严格分字段。","87 项测试通过（含真实 IR bridge 服务的端到端对齐）；release 离线安装、真实 SDK/Cordis 挂载与未认证拒绝验证通过。默认关闭，不自动安装或改模型配置。"] : [];
    rel=await call(path+'/releases',{method:'POST',json:{tag_name:tag,target_commitish:head,name:(dsh?'IR连接 ':'IR ')+version,body:notes.join('\n\n'),draft:dsh,prerelease:false}});
  } else if(!rel)throw Error('release not found');
  if(mode==='assets') {if(!dsh||!rel.draft)throw Error('uploads require matching draft');await inspectAssets(rel,true);}
  if(mode==='publish') {if(!dsh||!rel.draft)throw Error('only publish matching draft');await inspectAssets(rel);rel=await call(path+'/releases/'+rel.id,{method:'PATCH',json:{draft:false}});}
  if(mode==='verify') {await inspectAssets(rel);const latest=await call(path+'/releases/latest');if(latest.tag_name!==tag||rel.draft||rel.prerelease)throw Error('release is not the published latest version');}
  console.log(JSON.stringify({action:mode,tag,commit:head,draft:rel.draft,url:rel.html_url}));
}
