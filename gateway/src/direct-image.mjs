// 图片直连：把图片任务按结构化参数提交给豆包工作的无限画布，不创建聊天消息，不运行 Agent。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { imageWorkerFor } from './video-worker-host.mjs';
import { extFromMagic } from './files.mjs';
import { officialFieldsFromJob } from './official-video.mjs';

// 对外的型号名是豆园的叫法，提交时换成画布的型号编号。seedream_v43_flow 在豆包工作界面显示为 Seedream 4.5。
// 不知道的型号报错，不替换型号，也不转交 Agent。
const models={
 'seedream-4.5':'seedream_v43_flow',
 'seedream-v4.5':'seedream_v43_flow',
 'seedream-v43-flow':'seedream_v43_flow',
};
const flagged=value=>value===true||value===1||/^(1|true)$/i.test(String(value??''));

export function imageParameters(task,files=[]){
 const given=String(task.model||'seedream-4.5').trim();
 let use=models[given.toLowerCase().replaceAll('_','-').replace(/^doubao(-work)?\//,'')];
 // 也可以直接写画布的型号编号，原样提交，由豆包判断是否可用。
 if(!use&&/^seedream_[A-Za-z0-9_.-]+$/.test(given))use=given;
 if(!use)throw Error('直连暂不支持指定图片型号：'+given+'；当前可用的是 seedream-4.5');
 const ratio=task.ratio?String(task.ratio).trim():'';
 if(ratio&&!/^[1-9]\d?:[1-9]\d?$/.test(ratio))throw Error('图片比例请写成 1:1、16:9、3:4 这样的形式');
 const resolution=task.resolution?String(task.resolution).trim():'';
 if(resolution&&resolution.length>32)throw Error('图片分辨率的写法不受支持');
 let prompt=String(task.prompt||'').trim();
 const options={model:use,images:[],...(ratio?{ratio}:{}),...(resolution?{resolution}:{}),...(flagged(task.transparent)?{transparent:true}:{})};
 for(const file of files){
  const bytes=fs.readFileSync(file);
  if(bytes.length>10*1024*1024)throw Error('直连参考素材暂限10MB以内');
  const ext=extFromMagic(bytes.subarray(0,64));
  const mime={'.png':'image/png','.jpg':'image/jpeg','.webp':'image/webp'}[ext];
  if(!mime)throw Error('图片参考只支持 PNG、JPG、WebP：'+(ext||path.extname(file)||'未知类型'));
  options.images.push(`data:${mime};base64,${bytes.toString('base64')}`);
 }
 if(options.images.length>10)throw Error('参考图片最多 10 张');
 if(!prompt&&!options.images.length)throw Error('缺少图片提示词');
 return {prompt,options};
}

export function imagePending(message='原图片仍待核对，已保留原任务记录',extra={}){
 return Object.assign(Error(message),{code:'IMAGE_RESULT_PENDING',...extra});
}

// 只查询和下载原任务，不会重新提交。连续几次没取回就停下，留给人工核对原任务。
export async function waitExistingImage(run,job,target,{closed=()=>false,log=()=>{},delay=ms=>new Promise(resolve=>setTimeout(resolve,ms)),attempts=6}={}){
 let lastError='';
 for(let left=attempts;left>0&&!closed();left--){
  try{return await run('wait',{job,target},330000);}
  catch(error){
   if(/豆包官方生成失败/.test(String(error?.message||'')))throw Object.assign(error,{code:'IMAGE_UPSTREAM_FAILED'});
   lastError=error?.message||String(error);
   log('图片尚未确认完成，继续查询原任务 '+job.id+'，不重新生成');
   if(left>1&&!closed())await delay(8000);
  }
 }
 throw imagePending(lastError?'图片已提交，但没有取回成片，请核对原任务：'+lastError:'原图片仍待核对，已保留原任务记录');
}

export async function generateDirectImage(pool,task,files=[]){
 if(pool.closed)throw Error('接口已停止');
 const input=imageParameters(task,files),id=randomUUID(),dir=path.join(pool.cfg.dataDir,'direct-image',id);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const record=path.join(dir,'task.json');
 const journal={id,status:'submitting',model:input.options.model,createdAt:new Date().toISOString()};
 const save=()=>{const temp=record+'.part';fs.writeFileSync(temp,JSON.stringify(journal,null,2),{mode:0o600});fs.renameSync(temp,record);};
 pool.activeTasks.set(id,{kind:'image',startedAt:Date.now()});
 const run=(command,payload,timeout)=>imageWorkerFor(pool).run(command,payload,timeout);
 try{
  save();
  let job,done;
  try{
   job=JSON.parse(await run('submit',{...input,requestId:id},90000));
   journal.status='running';journal.job=job;save();
   pool.log('直连图片任务已提交：'+job.id+'（不经过 Agent）');
   done=JSON.parse(await waitExistingImage(run,job,path.join(dir,'output-image'),{closed:()=>pool.closed===true,log:pool.log}));
   if(!done.file||path.dirname(done.file)!==dir||!fs.existsSync(done.file))throw imagePending('图片已生成，但没有保存到本地，请核对原任务');
  }catch(error){
   journal.status=error.code==='IMAGE_UPSTREAM_FAILED'?'failed':'pending';journal.error=error.message;save();throw error;
  }
  const official=officialFieldsFromJob(job,done.official_url,done.creation_task_id);
  if(official.official_url)journal.official_url=official.official_url;
  journal.status='completed';save();
  const file={path:done.file,type:'image',source:'direct-api'};
  if(official.official_url)file.official_url=official.official_url;
  return {text:'图片生成完成',files:[file],finished:true,via:'direct-api',conversationId:job.conversationId,...official};
 }finally{pool.activeTasks.delete(id);}
}
