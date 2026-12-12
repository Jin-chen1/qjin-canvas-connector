import {directSkillPrompt} from './direct-skill.mjs';
import {waitExistingVideo,videoPending} from './video-wait.mjs';
// Structured video submission; no chat completion, agent, skill lookup or CLI prompt.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import timers from 'node:timers/promises';
import {videoWorkerFor} from './video-worker-host.mjs';
import {extFromMagic} from './files.mjs';
import {officialFieldsFromJob,readWaitOfficial} from './official-video.mjs';
// Canvas use_model values are Doubao Work video-menu ids. The desktop client lists
// Seedance 2.5 Flash as seedance_v2.5_flash, next to seedance_v2.5, seedance_v2.0 (Fast),
// seedance_v2.0_std and seedance_v2.0_mini. Flash is an exact id. Unknown names throw.
// Do not call normalizeSeedance(): it turns unknown names into 2.5 and names containing
// "fast" into 2.0 Fast.
// Official Volcengine Ark / ByteDance Seed duration ranges: 2.0, 2.0 Fast
// and 2.0 Mini are 4–15s; 2.5 and 2.5 Flash are 4–30s. Non-Flash resolution
// stays 720p because that is what this path has verified and checks after render.
const models={
 'seedance-2.5':{use:'seedance_v2.5',min:4,max:30,resolutions:['720p']},
 'seedance-2.0-fast':{use:'seedance_v2.0',min:4,max:15,resolutions:['720p']},
 'seedance-2.0':{use:'seedance_v2.0_std',min:4,max:15,resolutions:['720p']},
 'seedance-2.0-mini':{use:'seedance_v2.0_mini',min:4,max:15,resolutions:['720p']},
 'seedance-2.5-flash':{use:'seedance_v2.5_flash',min:4,max:30,resolutions:['480p','720p']},
};
const flashAliases={
 'seedance-v2.5-flash':'seedance-2.5-flash',
 'seedance-25-flash':'seedance-2.5-flash',
 'seedance-2-5-flash':'seedance-2.5-flash',
 'doubao-seedance-2-5-flash-261115':'seedance-2.5-flash',
};
// Ark 480p pixels (Seedance 2.5 series output table). Only a Flash 480p request uses them.
const flash480={'21:9':[992,432],'16:9':[854,480],'4:3':[752,560],'1:1':[640,640],'3:4':[560,752],'9:16':[480,854]};
// Placed before the upstream diagnosis: canvas-worker.mjs keeps only the first 500 characters of an error message.
const retryExhaustedNotice='豆包官方连续两次拒绝生成（已自动重试一次），反复点重试通常无效。常见原因：该豆包账号没有这个模型的可用点数或账号受限，也可能是指令、参考素材未通过官方检查。请在豆包工作里查看点数和用量；点数充足时，可精简指令或更换参考素材后再试。';
const flagged=value=>value===true||value===1||/^(1|true)$/i.test(String(value??''));
export function directOutputFrameOk(width,height,ratio,resolution){
 if(resolution!=='480p')return Math.min(width,height)===720;
 const expected=flash480[ratio];
 return !!expected&&width===expected[0]&&height===expected[1];
}
export function directParameters(task,files=[],{resuming=false}={}){
 if(!resuming&&(task.audioReferenceUrls?.length||task.referenceAssets?.some(asset=>asset?.type==='audio'))){
  throw Object.assign(Error('豆包工作直连目前只接受图片和 MP4 参考。请先将独立音频封装成带静态画面的 MP4，再作为参考视频提交。'),{code:'UNSUPPORTED_AUDIO_REFERENCE'});
 }
 const raw=String(task.model||'seedance-2.5').replaceAll('_','-').replace(/^doubao\//,'');
 const model=models[raw]?raw:flashAliases[raw];
 if(!models[model])throw Error('直连暂不支持指定模型：'+raw+'；不会替换模型或转交 Agent');
 const spec=models[model];
 const seconds=Number(task.duration??5);
 if(!Number.isInteger(seconds)||seconds<spec.min||seconds>spec.max)throw Error(`视频时长不受支持：${model} 仅支持 ${spec.min}–${spec.max} 秒的整数时长，当前为 ${Number.isFinite(seconds)?seconds:String(task.duration??'空')}`);
 const ratio=task.ratio||'9:16';if(!['21:9','16:9','4:3','1:1','3:4','9:16'].includes(ratio))throw Error('视频比例不受支持');
 const resolution=task.resolution||'720p';
 if(!spec.resolutions.includes(resolution))throw Error(model==='seedance-2.5-flash'?'Seedance 2.5 Flash 只支持480p和720p，不支持1080p、4K或样片模式':'直连目前仅验证720p，不能保证其他分辨率');
 if(model==='seedance-2.5-flash'&&(flagged(task.draft)||flagged(task.sample)||/^(draft|sample)$/i.test(String(task.mode||''))))throw Error('Seedance 2.5 Flash 不支持样片或草稿模式，不会改用其他型号');
 let prompt=String(task.prompt||'').trim();
 const options={model:spec.use,seconds,ratio,images:[],videos:[]};
 if(resolution==='480p')options.resolution='480p';
 for(const file of files){const bytes=fs.readFileSync(file);if(bytes.length>10*1024*1024)throw Error('直连参考素材暂限10MB以内');const ext=extFromMagic(bytes.subarray(0,64));const mime={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.mp4':'video/mp4'}[ext];if(!mime)throw Error('不支持的参考素材类型：'+ext);options[mime.startsWith('video')?'videos':'images'].push(`data:${mime};base64,${bytes.toString('base64')}`);}
 if(task.skillId)prompt=directSkillPrompt(task,{hasVideo:options.videos.length>0,hasImages:options.images.length>0,resuming});
 if(!prompt)throw Error('缺少视频提示词');
 return {prompt,options};
}
export async function generateDirectVideo(pool,task,files=[]){
 if(pool.closed)throw Error('接口已停止');
 const input=directParameters(task,files,{resuming:!!task.directVideoRecordId}),id=task.directVideoRecordId||randomUUID();if(!/^[a-f0-9-]{36}$/.test(id))throw Error('无效的任务恢复记录');const dir=path.join(pool.cfg.dataDir,'direct-video',id);fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const record=path.join(dir,'task.json');const journal=task.directVideoRecordId?JSON.parse(fs.readFileSync(record,'utf8')):{id,status:'submitting',model:task.model,canvasTask:task.taskId?task:undefined,createdAt:new Date().toISOString()};if(task.directVideoRecordId&&(!journal.job||journal.canvasTask?.taskId!==task.taskId)){throw videoPending('恢复记录缺少已提交的任务号，禁止重新生成');}if(pool.activeTasks.has(id))throw videoPending('原任务正在查询，禁止重复执行');pool.activeTasks.set(id,{kind:'video',taskId:task.taskId,startedAt:Date.parse(journal.createdAt)||Date.now()});const save=()=>{const temp=record+'.part';fs.writeFileSync(temp,JSON.stringify(journal,null,2),{mode:0o600});fs.renameSync(temp,record);};
 const run=(command,payload,timeout)=>videoWorkerFor(pool).run(command,payload,timeout);
 try{
  save();
  const submit=async(requestId)=>{
   const job=JSON.parse(await run('submit',{...input,requestId},90000));
   Object.assign(journal,{status:'running',job});
   const known=officialFieldsFromJob(job,journal.official_url);
   if(known.official_task_id)journal.official_task_id=known.official_task_id;
   if(known.creation_task_id)journal.creation_task_id=known.creation_task_id;
   save();
   pool.log('直连视频任务已提交：'+(known.official_task_id||job.id)+'（不经过 Agent）');
   return job;
  };
  let job=journal.job||await submit(id);
  const target=path.join(dir,'output-video.mp4');
  if(!fs.existsSync(target)){
   const wait=()=>waitExistingVideo(run,job,target,{closed:()=>pool.closed===true,log:pool.log});
   let waited;
   try{
    waited=await wait();
   }catch(error){
    // Retry only the generic error that Doubao Work has explicitly judged as failed, once, for a new canvas task of any model.
    // A recovered task may lack its original attachments.
    if(!task.taskId||task.directVideoRecordId||journal.retry||
       error.code!=='VIDEO_UPSTREAM_FAILED'||!/^豆包官方生成失败（code 3）：生成失败[，,]请重试[。.]?(?:$|。)/.test(error.message))throw error;
    pool.log('豆包已确认上一笔生成失败，8 秒后用原参数自动重试一次。');
    await timers.setTimeout(8000);
    if(pool.closed)throw videoPending('自动重试前应用已关闭，已保留原任务记录');

    const requestId=randomUUID();
    journal.retry={requestId,previousJob:job,previousError:error.message};
    journal.status='submitting';
    delete journal.job;
    delete journal.official_task_id;
    delete journal.creation_task_id;
    delete journal.official_url;
    save();
    try{
     job=await submit(requestId);
    }catch(submitError){
     throw videoPending('自动重试提交未确认，请核对豆包任务，避免重复提交：'+submitError.message);
    }
    try{
     waited=await wait();
    }catch(retryError){
     if(retryError.code==='VIDEO_UPSTREAM_FAILED')retryError.message=retryExhaustedNotice+retryError.message;
     throw retryError;
    }
   }
   const fresh=readWaitOfficial(waited);
   if(fresh.official_url)journal.official_url=fresh.official_url;
   if(fresh.creation_task_id)journal.creation_task_id=fresh.creation_task_id;
  }
  const official=officialFieldsFromJob(job,journal.official_url,journal.creation_task_id);if(official.official_task_id)journal.official_task_id=official.official_task_id;if(official.official_url)journal.official_url=official.official_url;if(official.creation_task_id)journal.creation_task_id=official.creation_task_id;else delete journal.creation_task_id;const probe=JSON.parse(execFileSync(pool.cfg.ffprobeBinary||'ffprobe',['-v','error','-show_streams','-show_format','-of','json',target],{env:pool.env,windowsHide:true,encoding:'utf8',timeout:30000}));const stream=probe.streams?.find(s=>s.codec_type==='video');const [rw,rh]=input.options.ratio.split(':').map(Number);if(!stream||Math.abs(Number(probe.format?.duration)-input.options.seconds)>1||(input.options.resolution==='480p'?!directOutputFrameOk(stream.width,stream.height,input.options.ratio,'480p'):(Math.abs(stream.width/stream.height-rw/rh)>.02||Math.min(stream.width,stream.height)!==720)))throw Error('成片时长、比例或分辨率与请求不一致，请核对原任务');journal.metadata={duration:probe.format.duration,width:stream.width,height:stream.height};journal.status=task.taskId?'media_ready':'completed';save();const file={path:target,type:'video',source:'direct-api'};if(official.official_url)file.official_url=official.official_url;return {text:'视频生成完成',files:[file],finished:true,via:'direct-api',conversationId:job.conversationId,...official};
 }catch(e){journal.status=e.code==='VIDEO_UPSTREAM_FAILED'?'failed':'pending';journal.error=e.message;save();if(journal.job&&e.code!=='VIDEO_UPSTREAM_FAILED')e.code='VIDEO_RESULT_PENDING';throw e;}finally{pool.activeTasks.delete(id);}
}

export function pendingDirectVideos(dataDir){const root=path.join(dataDir,"direct-video");if(!fs.existsSync(root))return [];return fs.readdirSync(root).flatMap(id=>{try{const j=JSON.parse(fs.readFileSync(path.join(root,id,"task.json")));return ["running","pending","media_ready"].includes(j.status)&&j.job&&j.canvasTask?.taskId?[{...j.canvasTask,directVideoRecordId:id}]:[];}catch{return [];}});}

export function markDirectDelivered(dataDir,taskId){const root=path.join(dataDir,"direct-video");if(!fs.existsSync(root))return;for(const id of fs.readdirSync(root)){try{const file=path.join(root,id,"task.json"),j=JSON.parse(fs.readFileSync(file));if(j.canvasTask?.taskId===taskId && j.status==="media_ready"){j.status="delivered";fs.writeFileSync(file,JSON.stringify(j,null,2),{mode:0o600});}}catch{}}}
