import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';import {spawn} from 'node:child_process';import {randomUUID} from 'node:crypto';
import {cliEnvironment} from './cli-pool.mjs';import {generateDirectVideo} from './direct-video.mjs';import {generateDirectImage} from './direct-image.mjs';import {settleDirectRun} from './direct-diag.mjs';import {warmDirectVideoSession} from './video-worker-host.mjs';
const worker=fileURLToPath(new URL('../direct/chat-worker.mjs',import.meta.url)).replace(/app\.asar([\\/])/,'app.asar.unpacked$1');
export class DirectPool{
 constructor({cfg,log=()=>{}}){this.cfg=cfg;this.log=log;this.env=cliEnvironment(cfg);this.children=new Set();this.activeTasks=new Map();this.closed=false;this.signedIn=false;this.catalog={};this.app={start:async()=>{if(!fs.existsSync(worker))throw Error('缺少聊天直连模块');}};}
 async run(command,payload,{signal,onLine,timeoutMs=240000}={}){const pool=this;return new Promise((resolve,reject)=>{let out='',err='',buffer='';const c=spawn(this.cfg.nodeBinary||'node',[worker,command],{env:this.env,windowsHide:true,stdio:['pipe','pipe','pipe']});this.children.add(c);const abort=()=>c.kill('SIGTERM');signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();const timer=setTimeout(abort,timeoutMs);const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);this.children.delete(c);};c.stdout.setEncoding('utf8');c.stdout.on('data',b=>{const t=b.toString();out+=t;buffer+=t;let i;while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);if(line&&onLine)try{onLine(JSON.parse(line));}catch(e){err=e.message;abort();}}});c.stderr.on('data',b=>err=(err+b).slice(-65536));c.once('error',e=>{cleanup();reject(e);});c.once('close',code=>{cleanup();if(signal?.aborted)return reject(signal.reason||Error('请求已取消'));const settled=settleDirectRun({code,stderr:err,log:line=>pool.log(line)});if(settled.ok)resolve(out);else reject(Error(settled.error));});c.stdin.on('error',()=>{});c.stdin.end(JSON.stringify(payload));});}
 async start(){this.signedIn=false;this.log('开始验证豆包登录');let raw;try{raw=await this.run('models',{}, {timeoutMs:900000});}catch(e){this.log('豆包登录验证失败 '+(e?.message||e));throw e;}const list=JSON.parse(raw);this.catalog=Object.fromEntries(list.map(m=>[m.id,m]));if(!this.catalog['doubao-work-auto'])throw Error('当前账号没有自动聊天模型');fs.mkdirSync(this.cfg.dataDir,{recursive:true,mode:0o700});fs.writeFileSync(path.join(this.cfg.dataDir,'direct-models.json'),JSON.stringify(this.models()),{mode:0o600});this.signedIn=true;this.log('登录已验证：聊天和视频均走接口直连，不启动 CLI Agent');void warmDirectVideoSession(this);}
 models(){return {auto:{label:'自动'},...this.catalog};}
 labelOf(id){const aliases={'doubao-2.1-lite':'doubao-work-lite','doubao-2.1-pro':'doubao-work-pro'};const resolved=aliases[id]|| (id==='auto'?'doubao-work-auto':id);if(!this.catalog[resolved])throw Error('当前账号未提供指定模型：'+id);return resolved;}
 get active(){return this.activeTasks.size>0;}
 status(){return {backend:'direct-api',chatBackend:'direct-api',videoBackend:'direct-api',chatAgent:false,videoAgent:false,signedIn:this.signedIn,maxWindows:null,maxConcurrent:null,concurrencyLimited:false,windows:[],busy:this.activeTasks.size,queued:0};}
 close(){this.closed=true;for(const c of this.children)c.kill('SIGTERM');this.signedIn=false;}
 generateVideo(task,files=[]){return generateDirectVideo(this,task,files);}
 generateImage(task,files=[]){return generateDirectImage(this,task,files);}
 async ask(prompt,options={}){
  if(this.closed)throw Error('接口已停止');if(options.files?.length)throw Error('聊天直连目前仅接受文字；参考图片或视频请使用图片、视频生成接口');
  // tools 交给内置直连协议：它把工具定义写进提示词，并把豆包按约定 JSON 返回的调用解析成 OpenAI tool_calls。
  // 豆园本身不执行这些工具，执行方是调用方（例如编码构建器）。
  const body=options.requestBody||{};if(body.functions?.length)throw Error('聊天直连不支持旧版 functions 参数，请改用 tools');
  const id=randomUUID(),dir=path.join(this.cfg.dataDir,'direct-chat');fs.mkdirSync(dir,{recursive:true,mode:0o700});let history=[];
  if(options.conversationId){if(!/^[a-f0-9-]{36}$/.test(options.conversationId))throw Error('不支持继续旧 Agent 会话，请开启直连会话');try{history=JSON.parse(fs.readFileSync(path.join(dir,options.conversationId+'.json')));}catch{throw Error('找不到直连聊天历史，请传入完整 messages');}}
  const messages=body.messages?.length?body.messages:[...history,{role:'user',content:prompt}];for(const m of messages)if(!textOnlyContent(m?.content))throw Error('当前聊天直连仅支持文字消息');
  const model=this.labelOf(options.model||'auto');this.activeTasks.set(id,{kind:'chat',startedAt:Date.now()});let text='',reasoning='',done=false;const toolCalls=[];
  try{await this.run('chat',{...body,model,messages,stream:true},{signal:options.signal,onLine:v=>{if(v.delta?.content)text+=v.delta.content;if(v.delta?.reasoning_content)reasoning+=v.delta.reasoning_content;if(Array.isArray(v.delta?.tool_calls))for(const c of v.delta.tool_calls)toolCalls.push(openAIToolCall(c));if(v.done)done=true;options.onUpdate?.({text,reasoning,files:[]});}});if(!done)throw Error('未收到聊天完成标记');const assistant={role:'assistant',content:toolCalls.length&&!text?null:text,...toolCalls.length?{tool_calls:toolCalls}:{}};fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify([...messages,assistant]),{mode:0o600});return {text,reasoning,files:[],finished:true,via:'direct-api',conversationId:id,...toolCalls.length?{tool_calls:toolCalls}:{}};}finally{this.activeTasks.delete(id);}
 }
}

export function cachedDirectModels(dataDir){try{const m=JSON.parse(fs.readFileSync(path.join(dataDir,"direct-models.json"),"utf8"));return {auto:{label:"自动"},...Object.fromEntries(Object.entries(m).filter(([id,v])=>typeof id==="string"&&typeof v?.label==="string").map(([id,v])=>[id,{label:v.label}]))};}catch{return {auto:{label:"自动"}}}}

// 文字消息：字符串、null（带 tool_calls 的 assistant 常见）、或只含文字片段的数组。
function textOnlyContent(c){if(c==null||typeof c==='string')return true;return Array.isArray(c)&&c.every(p=>p&&['text','input_text'].includes(p.type)&&typeof p.text==='string');}
function openAIToolCall(c){const f=c?.function??{};const args=typeof f.arguments==='string'?f.arguments:JSON.stringify(f.arguments??{});return {id:typeof c?.id==='string'&&c.id?c.id:'call_'+randomUUID().replaceAll('-',''),type:'function',function:{name:String(f.name??''),arguments:args}};}
