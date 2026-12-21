/** One-shot official desktop CLI deployment; no GUI, core edit, or replacement service. */
import { readFile, writeFile, mkdtemp } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const target='dsh-ir-connect'
const root=resolve('.'), version=JSON.parse(await readFile(join(root,'package.json'),'utf8')).version
const asset=join(root,'dist',version+'-final',target+'-'+version+'.tgz')
const report=JSON.parse(await readFile(join(root,'dist',version+'-final','verification.json'),'utf8'))
if(report.sha256!==createHash('sha256').update(await readFile(asset)).digest('hex'))throw Error('asset differs from verification')
const profile=join(process.env.DSH_HOME||join(homedir(),'.dsh'),'profiles','desktop')
const packagePath=join(profile,'package.json'), before=JSON.parse(await readFile(packagePath,'utf8'))
const snapshot=await mkdtemp(join(tmpdir(),'dsh-uac-deploy-'))
for(const file of ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','cordis.patch.yml']) await writeFile(join(snapshot,file),await readFile(join(profile,file)))
const installed=async()=>{const out={};for(const name of Object.keys(before.dependencies)){const p=JSON.parse(await readFile(join(profile,'node_modules',name,'package.json'),'utf8'));out[name]=p.version}return out}
const versions=await installed()
const program=join(process.env.LOCALAPPDATA||join(homedir(),'AppData','Local'),'Programs','DeepSeek Harness','DeepSeek Harness.exe')
const entry=join(process.env.LOCALAPPDATA||join(homedir(),'AppData','Local'),'Programs','DeepSeek Harness','resources','app.asar','dsh','node_modules','@deepseek-ai','dsh-desktop-host','lib','cli.js')
const args=['--expose-internals',entry,'plugin','--profile','desktop','add',asset,'--offline','--ignore-scripts','--fetch-retries=0','--reporter=append-only']
console.log(JSON.stringify({asset,profile,snapshot,installed:versions[target],command:[program,...args]}))
if(!process.argv.includes('--install'))process.exit(0)
const run=spawnSync(program,args,{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true,timeout:120000})
console.log(JSON.stringify({exitCode:run.status,signal:run.signal,error:run.error?.message,stdout:run.stdout,stderr:run.stderr}))
const after=JSON.parse(await readFile(packagePath,'utf8')), actual=await installed()
const strip=p=>{const q=structuredClone(p);delete q.dependencies[target];return q}
const unchanged=JSON.stringify(strip(before))===JSON.stringify(strip(after)) && Object.keys(versions).filter(n=>n!==target).every(n=>actual[n]===versions[n])
console.log(JSON.stringify({installed:actual[target],otherProfileEntriesUnchanged:unchanged,snapshot}))
if(run.status!==0 || run.error || run.signal || actual[target]!==version || !unchanged)process.exitCode=1
