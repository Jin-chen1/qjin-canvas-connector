import {generateDirectVideo} from './direct-video.mjs';
import {warmDirectVideoSession} from './video-worker-host.mjs';
// Native CLI backend. Never falls back to desktop automation or automatically resubmits.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {extFromMagic} from './files.mjs';
// Finder/LaunchServices do not load the user's shell startup files.
export function cliEnvironment(cfg = {}, env = process.env, home = os.homedir()) {
 const dirs = [cfg.nodeBinary ? path.dirname(cfg.nodeBinary) : '', path.join(home,'.local','bin'), path.join(home,'.volta','bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', ...(env.PATH || '').split(path.delimiter)].filter(Boolean);
 return {...env,PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',...(cfg.clientBinary?{DOUBAO_WORK_DESKTOP_BINARY:cfg.clientBinary}:{}), ...(cfg.uvBinary?{DOUBAO_WORK_UV:cfg.uvBinary,UV_PYTHON:cfg.runtimePlatform==='win32'?'cpython-3.12-windows-x86_64-none':'3.12',UV_PYTHON_PREFERENCE:'only-managed'}:{}), PATH: [...new Set(dirs)].join(path.delimiter)};
}
export class CliPool {
 constructor({cfg,log=()=>{}}){this.cfg=cfg;this.log=log;this.signedIn=false;this.active=null;this.activeTasks=new Map();this.children=new Set();this.env=cliEnvironment(cfg);this.binary=cfg.cliBinary||path.join(os.homedir(),'.local/bin',process.platform==='win32'?'doubao.cmd':'doubao');this.app={start:async()=>{if(!fs.existsSync(this.binary))throw Error('未找到豆包 CLI，请配置 cliBinary');execFileSync(this.binary,['--version'],{timeout:15000,stdio:'pipe',env:this.env});}};}
 async start(){execFileSync(this.binary,['auth','status','--verify'],{timeout:30000,stdio:'pipe',env:this.env});this.signedIn=true;this.log('CLI 登录已验证；画布视频通过接口直连，不发送聊天或操作窗口');void warmDirectVideoSession(this);}
 models(){return {auto:{label:'CLI 默认模型'}}} labelOf(id){if(id!=='auto')throw Error('CLI 后端仅暴露 auto；视频型号由提示词及上游真实能力核对');return 'auto'}
 status(){return {backend:'cli',videoBackend:'direct-api',videoAgent:false,signedIn:this.signedIn,maxWindows:1,windows:[],busy:this.active?1:0,queued:0};}
 close(){for(const c of this.children)c.kill('SIGTERM');this.signedIn=false;}
 async generateVideo(task,files=[]){return generateDirectVideo(this,task,files);}
 async ask(prompt,options={}){
  if(this.active)throw Object.assign(Error('CLI 正在处理任务，请等待完成，勿重复提交'),{code:'CLI_BUSY'});
  const id=randomUUID(),dir=path.join(this.cfg.dataDir,'cli-tasks',id);fs.mkdirSync(dir,{recursive:true,mode:0o700});this.active=id;
  const journal={id,backend:'cli',status:'running',created:new Date().toISOString()};const save=()=>fs.writeFileSync(path.join(dir,'task.json'),JSON.stringify(journal,null,2),{mode:0o600});save();
  try{
   const inputs=[];for(const [i,src] of (options.files??[]).entries()){if(typeof src!=='string'||!fs.existsSync(src)||!fs.statSync(src).isFile())throw Error('CLI 附件必须是已下载的本地文件');const dest=path.join(dir,`input-${i+1}${path.extname(src)}`);fs.copyFileSync(src,dest);inputs.push(dest);}
   const message=prompt+'\n附件（只作参考，不得作为产出）：\n'+inputs.join('\n')+'\n使用当前 CLI 可用工具真实执行。若型号不可用或需要批准，明确报告并停止，不得自行批准或换模型。只生成一次，不要自动重试。将最终回复保存为 result.txt；真实生成的媒体下载到本目录，文件名以 output- 开头。输入附件、图片、分镜文案不得冒充成片视频。';
   let stdout='',stderr='';await new Promise((resolve,reject)=>{const child=spawn(this.binary,['-C',dir,'--permission-mode','ask_risky','-p',message],{shell:false,env:this.env,stdio:['ignore','pipe','pipe']});this.children.add(child);let timedOut=false;const timer=setTimeout(()=>{timedOut=true;child.kill('SIGTERM');},options.totalMs??600000);const consume=(which,b)=>{if(which==='out')stdout=(stdout+b).slice(-100000);else stderr=(stderr+b).slice(-100000)};child.stdout.on('data',b=>consume('out',b));child.stderr.on('data',b=>consume('err',b));child.once('error',reject);child.once('close',code=>{clearTimeout(timer);this.children.delete(child);if(timedOut)reject(Error('CLI 执行超时，结果未知；请核对原任务，不要重新生成'));else if(code!==0)reject(Error('CLI 未完成：请检查本机 CLI 登录、工具能力和原生批准提示'));else resolve();});});
   const resultFile=path.join(dir,'result.txt');const text=fs.existsSync(resultFile)?fs.readFileSync(resultFile,'utf8'):stdout;
   const files=[];for(const n of fs.readdirSync(dir)){if(!/^output-/i.test(n))continue;const p=path.join(dir,n);if(fs.lstatSync(p).isSymbolicLink()||!fs.statSync(p).isFile())continue;const fd=fs.openSync(p,'r');const h=Buffer.alloc(64);const count=fs.readSync(fd,h,0,64,0);fs.closeSync(fd);const ext=extFromMagic(h.subarray(0,count));if(!['.mp4','.mov','.webm'].includes(ext))continue;
    try{const probe=JSON.parse(execFileSync(this.cfg.ffprobeBinary||'ffprobe',['-v','error','-show_streams','-show_format','-of','json',p],{timeout:30000,encoding:'utf8',env:this.env}));if(!probe.streams?.some(s=>s.codec_type==='video')||!(Number(probe.format?.duration)>0))continue;files.push({path:p,type:'video',source:'cli'});}catch{throw Error('CLI 产物未通过视频校验；请安装 ffprobe 或检查视频文件');}}
   journal.status=files.length?'media_ready':'no_video';save();return {text,files,finished:true,via:'cli',conversationId:id};
  }catch(e){journal.status='unknown';journal.error=e.message;save();throw e;}finally{this.active=null;}
 }
}
