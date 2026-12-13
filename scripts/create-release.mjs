// From the repository being published: node <this file> inspect|create|release|assets|publish|verify.
// Only the two named projects and official GitHub endpoints are accepted. Never print credentials.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
const owner = 'yuexian7';
const pack = JSON.parse(await readFile('package.json', 'utf8'));
const dsh = pack.name === 'dsh-upstream-auto-continue';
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
  const bundle='dsh-upstream-auto-continue-'+version+'.tgz';
  const assets=dsh ? [bundle,bundle+'.sha256'] : [];
  const inspectAssets=async(rel,upload=false)=>{
    if (!dsh) return;
    const dir=process.argv[3]; if (!dir) throw Error('verified asset directory required');
    const report=JSON.parse(await readFile(join(dir,'verification.json'),'utf8'));
    if(!report.ok||!report.offlineInstall||!report.payloadMatchesSource||report.tarball!==bundle) throw Error('invalid package verification');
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
    const notes=dsh ? [
      '适配 DSH 0.3.0-rc.1：官方 SDK 回归通过，engines.dsh 与 peer 支持 >=0.2.2-rc.5 <0.4.0，不使用版本豁免。',
      '忽略历史 irWorkspace 配置，保留可选的手动桥接信息文件；保存设置会只写当前有效字段。',
      '保留双向 challenge 确认、共享最近测试记录、原生设置入口和严格来源身份校验；连通灯仅证明桥接可达，不代表真实付费模型恢复已经成功。',
      '支持范围不变：仅在精确终端回执、原会话和单次置后 ACK 一致时发送一次「继续」；默认关闭，不修改原组或停用账户。',
      '发布包通过构建、80 项回归、独立离线安装、payload 校验、真实 Cordis/DSH SDK 及 Desktop 等价载体门禁。真实付费模型恢复未测。'
    ] : [
      '模型列表新增「调用限制」列，每个模型可直接切换「全部 / 仅聊天」，用来标记只适合纯对话的模型。',
      '请求带工具时，仅聊天模型会被排到候选队尾，而不是删除或改写请求里的模型名；不新建路由组，也不写 providers.json，避免与 magpie 的异步重载抢文件。',
      '设置页新增四项路由生效范围（调用限制 / 上下文压缩 / 上游异常处理 / 图片预处理），默认值与旧行为一致；最近 10 次生效记录由宿主从 magpie 的请求归档反推。',
      '错误码收敛：408 超时、429 限流、5xx 和连接中断不再由插件当异常处理，交给 magpie 自己换下一个候选；插件只补它识别不了的 200 包内错误与回复中途断流。400/403/404/422 一次即暂停使用 15 分钟。',
      '发布前验证：54 个离线测试文件全部通过，发布门禁 SUMMARY 54 failed=0 skipped=0；本机安装已备份后升级到 0.9.5。'
    ];
    rel=await call(path+'/releases',{method:'POST',json:{tag_name:tag,target_commitish:head,name:(dsh?'上游异常自动继续 ':'IR ')+version,body:notes.join('\n\n'),draft:dsh,prerelease:false}});
  } else if(!rel)throw Error('release not found');
  if(mode==='assets') {if(!dsh||!rel.draft)throw Error('uploads require matching draft');await inspectAssets(rel,true);}
  if(mode==='publish') {if(!dsh||!rel.draft)throw Error('only publish matching draft');await inspectAssets(rel);rel=await call(path+'/releases/'+rel.id,{method:'PATCH',json:{draft:false}});}
  if(mode==='verify') {await inspectAssets(rel);const latest=await call(path+'/releases/latest');if(latest.tag_name!==tag||rel.draft||rel.prerelease)throw Error('release is not the published latest version');}
  console.log(JSON.stringify({action:mode,tag,commit:head,draft:rel.draft,url:rel.html_url}));
}
