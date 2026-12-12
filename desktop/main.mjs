// Q金画布连接器：只做一件事——在本机豆包工作里执行 Q金画布的视频和图片生成任务，并把成片、图片回传给画布。
// 做法沿用豆园的画布执行器；去掉了豆园的本机接口服务、云端连接、授权和自动更新。
// 只保留一项对云端的访问：自保护检查与上报（见 security.mjs）。
// 线上画布要求飞书登录，登录后才能配对、接单和回传（见 feishu-login.mjs）。
import {app,BrowserWindow,ipcMain,clipboard,Menu,nativeImage,shell,dialog} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {initLogger,installAppHooks,attachWebContents,setBreadcrumb,log,logError,redact,readDiagnosticLogs,logDirectory,exportDiagnosticLogs,diagnosticFileName} from './logger.mjs';
import {setShutdownReason,clearShutdownReason,getShutdownReason,formatShutdownSnapshot} from '../gateway/src/shutdown-state.mjs';
import {logPendingRecoveryScan} from '../gateway/src/pending-recovery-log.mjs';
import {parsePairLink,pairingIdentity,pairCanvasDevice,PairError,canvasLabel,listPairedBindings} from '../gateway/src/canvas-pairing.mjs';
import {createGuard,isBannedError} from './security.mjs';
import {createFeishuLogin} from './feishu-login.mjs';

const root=path.dirname(fileURLToPath(import.meta.url));
const WIN_W=760,WIN_H=660;
// 线上画布要求飞书登录
const ONLINE_BASE='https://bytedance.feishuapp.com/app/app_17kq7dgcxh9';
const isPairLink=raw=>typeof raw==='string'&&/^qjin-canvas:/i.test(raw);
app.setName('Q金画布连接器');
// 连接器的窗口只显示本机界面，不在系统存储里保存需要加密的内容。
// 安装包没有签名，如果不改用自带的简易存储，第一次打开和每次升级后系统都会弹出钥匙串授权提示，不点允许就卡在启动阶段。
if(process.platform==='darwin')app.commandLine.appendSwitch('use-mock-keychain');
try{
  if(process.platform==='win32'){
    app.setAppUserModelId('cn.beangarden.qjinconnector');
    app.setPath('userData',path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'qjin-canvas-connector'));
  }else{
    app.setPath('userData',path.join(app.getPath('appData'),'qjin-canvas-connector'));
  }
}catch(e){
  initLogger();
  logError('设置用户目录失败',e);
}
initLogger({version:(()=>{try{return app.getVersion();}catch{return '0.0.0';}})(),packaged:(()=>{try{return app.isPackaged;}catch{return false;}})()});
installAppHooks(app);

let pendingPairLink,handlePairLink,revealWindow;
function receivePairLink(raw){
  if(!isPairLink(raw))return;
  if(handlePairLink)void handlePairLink(raw);
  else pendingPairLink=raw;
}
app.on('open-url',(event,url)=>{event.preventDefault();receivePairLink(url);});
const ownsInstance=app.requestSingleInstanceLock();
if(!ownsInstance)app.quit();
else app.on('second-instance',(_event,argv)=>{
  const link=argv.find(isPairLink);
  if(link)receivePairLink(link);else revealWindow?.();
});
if(ownsInstance)receivePairLink(process.argv.find(isPairLink));

let load,findApp,configureRuntime,DirectPool,startCanvasWorker,stopCanvasWorker,pauseCanvasWorkerForPairing;
try{
  ({load,findApp}=await import('../gateway/src/config.mjs'));
  ({configureRuntime}=await import('../gateway/src/runtime.mjs'));
  ({DirectPool}=await import('../gateway/src/direct-pool.mjs'));
  ({startCanvasWorker,stopCanvasWorker,pauseCanvasWorkerForPairing}=await import('../gateway/src/canvas-worker.mjs'));
}catch(e){
  logError('加载主模块失败',e);
  throw e;
}

// 本机设备码：只用于配对时识别这台电脑，不是授权码。
const deviceOf=identity=>'QJ-'+createHash('sha256').update(identity).digest('hex').slice(0,24).toUpperCase();
const busyMessage='豆包工作正在其他窗口中运行，请先完成任务并用 ⌘Q 退出它，再重新启动。';

if(ownsInstance)app.whenReady().then(async()=>{
  setBreadcrumb('startup');
  log('主进程已就绪');
  const iconPng=path.join(root,'../build/icon.png');
  const appIcon=fs.existsSync(iconPng)?nativeImage.createFromPath(iconPng):undefined;
  if(appIcon&&!appIcon.isEmpty()){
    if(process.platform==='darwin'&&app.dock)app.dock.setIcon(appIcon);
    try{app.setAboutPanelOptions({applicationName:'Q金画布连接器',iconPath:iconPng});}catch{}
  }
  // 连接器自己的数据目录，与豆园分开。
  process.env.DOUBAO_GATEWAY_HOME=path.join(app.getPath('userData'),'gateway');
  let cfg=load();
  let identity;
  try{
    identity=process.platform==='darwin'
      ?execFileSync('/usr/sbin/ioreg',['-rd1','-c','IOPlatformExpertDevice'],{encoding:'utf8'}).match(/"IOPlatformUUID" = "([^"]+)"/)[1]
      :execFileSync('reg.exe',['query','HKLM\\SOFTWARE\\Microsoft\\Cryptography','/v','MachineGuid'],{encoding:'utf8',windowsHide:true}).match(/MachineGuid\s+REG_SZ\s+(\S+)/)[1];
  }catch(e){logError('无法读取本机设备标识',e);throw Error('无法读取本机设备标识，请检查系统权限');}
  const device=deviceOf(identity);
  // 线上画布要求飞书登录。登录状态保存在连接器自己的会话分区里，重启后不用重新登录。
  // 联调时设置 QJIN_CONNECTOR_LOGIN_BASE，可以让本机的画布地址也按「需要飞书登录」处理。
  const loginBase=(process.env.QJIN_CONNECTOR_LOGIN_BASE||ONLINE_BASE).replace(/\/+$/,'');
  const isOnline=url=>typeof url==='string'&&(url===loginBase||url.startsWith(loginBase+'/'));
  const feishu=createFeishuLogin({
    partition:'persist:qjin-feishu',base:loginBase,device,isOnline,log,
    onChange:handleFeishuState,
  });
  // 访问线上画布的请求带上飞书登录，其它地址照旧
  const canvasFetch=(url,init)=>(feishu.fetchFor(url)||fetch)(url,init);
  // 自保护：只在对外发布的安装包里生效，检查程序是否被改动、这台电脑是否已被云端登记。
  const security=createGuard({device,dataDir:()=>cfg.dataDir,fetchImpl:canvasFetch});
  const recordFile=path.join(app.getPath('userData'),'records.json');
  let records=[];
  try{records=JSON.parse(fs.readFileSync(recordFile,'utf8'));}catch{}
  function recordCall(r){
    if(!r?.id)return;
    records=records.filter(x=>x.id!==r.id);
    records.unshift(r);
    records=records.slice(0,50);
    fs.writeFileSync(recordFile,JSON.stringify(records));
  }
  let pool=null,worker=null,starting=false,lastError='',win=null,feishuPaused=false;
  let canvasStartup=null,pairingExchange=false,pairingInProgress=false;
  const {loadCredentials}=await import('../gateway/src/canvas-worker.mjs');

  // 执行器连接的画布是否要求飞书登录（最近配对的那个画布）
  function needLogin(){
    try{return isOnline(listPairedBindings(cfg.dataDir,log)[0]?.baseUrl);}catch{return false;}
  }
  function handleFeishuState(state){
    if(state==='logged-out')pauseForLogin();
    else if(state==='logged-in')void resumeAfterLogin().catch(e=>logError('飞书登录后恢复接单失败',e));
  }
  // 飞书登录失效：执行器停止领取新任务，正在生成的任务继续，回传等登录恢复后补做
  function pauseForLogin(){
    if(!worker?.running||feishuPaused)return;
    feishuPaused=true;
    worker.pairingPaused=true;
    worker.claimController?.abort();
    log('飞书登录已失效，执行器暂停接单；重新登录后自动恢复');
  }
  async function resumeAfterLogin(){
    if(!feishuPaused)return;
    feishuPaused=false;
    if(worker?.running){
      worker.pairingPaused=false;
      // 登录失效期间没能回传的任务现在补传
      let names=[];
      const workDir=worker.creds?.workDir||'';
      try{names=fs.readdirSync(workDir);}catch{}
      for(const name of names){
        const file=path.join(workDir,name,'delivery.json');
        if(!fs.existsSync(file))continue;
        try{
          const record=JSON.parse(fs.readFileSync(file,'utf8'));
          if(['save','upload','result'].includes(record?.stage))worker.dispatch({taskId:name,model:record.model,deliveryOnly:true});
        }catch(e){logError(`画布任务 ${name} 的回传记录无法读取`,e);}
      }
      worker.wake?.();
      return;
    }
    if(pool?.signedIn)await connectCanvas(pool);
  }

  function connectCanvas(current){
    if(!current?.signedIn||pool!==current||pairingExchange)return Promise.resolve(null);
    // 线上画布还没登录飞书时先不启动执行器，登录后自动上线
    if(needLogin())return feishu.ready().then(ready=>{
      if(!ready){feishuPaused=true;log('线上画布需要飞书登录：登录后执行器自动上线');return null;}
      return bringOnline(current);
    });
    return bringOnline(current);
  }
  function bringOnline(current){
    return startCanvasWorker({pool:current,cfg,log,logError,onRecord:recordCall,fetchFor:feishu.fetchFor}).then(instance=>{
      worker=instance;
      feishuPaused=false;
      return instance;
    }).catch(async error=>{
      // 画布明确拒绝这台电脑连接时，按已登记处理
      if(isBannedError(error)){await security.banned(error.message);return null;}
      throw error;
    });
  }
  async function stop(why='user-stop'){
    setBreadcrumb('stop');
    setShutdownReason(why);
    log.warn(formatShutdownSnapshot('正在停止连接器'));
    worker=null;
    feishuPaused=false;
    await stopCanvasWorker();
    pool?.close();
    pool=null;
    starting=false;
  }
  async function start(){
    if(pool||starting)return;
    // 自保护检查通过后才启动（从源码运行时这项检查直接通过）
    await verified;
    setBreadcrumb('start');
    clearShutdownReason();
    starting=true;
    lastError='';
    try{
      // 安装包里用自带的运行组件；从源码运行时用本机的 node。
      const runtimeDir=path.join(process.resourcesPath||'','runtime');
      cfg=configureRuntime(cfg,fs.existsSync(path.join(runtimeDir,process.platform==='win32'?'node.exe':'node'))?process.resourcesPath:null);
      const current=new DirectPool({cfg,log});
      pool=current;
      // 先确认能拉起豆包工作，再在后台等待登录。
      await current.app.start({timeout:60000});
      if(pool!==current)return;
      setBreadcrumb('verify doubao login');
      log('正在验证豆包登录');
      canvasStartup=current.start().then(
        ()=>connectCanvas(current).catch(e=>logError('画布执行器上线失败',e)),
        async e=>{
          if(pool!==current)return;
          setBreadcrumb('verify doubao login');
          lastError=redact(e.message||'豆包登录验证失败');
          logError('豆包登录验证失败',e);
          logPendingRecoveryScan(cfg.dataDir,log,{canvasWorkerReady:false,skipAllReason:'登录验证失败，未启动画布执行器'});
          await stop('login-verify-failed');
        });
    }catch(e){
      lastError=e.code==='app_busy'?busyMessage:e.message;
      logError(lastError,e);
      await stop('startup-failed');
      throw e;
    }finally{
      starting=false;
    }
  }
  function paired(){
    try{
      return listPairedBindings(cfg.dataDir,log).map(b=>({
        baseUrl:b.baseUrl,
        label:canvasLabel(b.baseUrl,b.tenantName),
        userName:b.userName||'',
        userId:b.userId,
        online:!!worker?.running,
        loginRequired:isOnline(b.baseUrl),
      }));
    }catch(e){
      logError('读取已配对的画布失败',e);
      return [];
    }
  }
  function snapshot(){
    const found=findApp({...cfg,app:''});
    return {
      on:!!pool,starting,
      error:lastError,
      status:pool?.status()??null,
      found:found.app.name==='豆包工作'&&!!found.binary,
      worker:worker?{running:worker.running===true}:null,
      paired:paired(),
      feishu:feishu.view(),
      feishuNeeded:needLogin(),
      feishuPaused,
      records,
      device,
      logDir:logDirectory(),
      version:app.getVersion(),
    };
  }

  function showMain(){if(!win||win.isDestroyed())return;if(win.isMinimized())win.restore();win.show();win.focus();}
  revealWindow=()=>{if(!win||win.isDestroyed())createWindow();showMain();};
  const notify=(type,message,detail='')=>dialog.showMessageBox(win,{type,title:'Q金画布连接器',message,detail,buttons:['知道了']});

  handlePairLink=async raw=>{
    if(process.platform!=='darwin'&&process.platform!=='win32')return;
    if(pairingInProgress)throw Error('正在处理另一个配对请求，请稍后再试');
    pairingInProgress=true;
    let base='';
    try{
      revealWindow();
      ({base}=parsePairLink(raw));
      // 线上画布要求飞书登录：没登录时先打开登录窗口，登录后再继续配对
      if(isOnline(base)&&!(await feishu.login({parent:win})).ok)throw Object.assign(Error('需要登录飞书后才能连接画布。'),{userMessage:true});
      const credentials=loadCredentials(cfg.dataDir,log);
      const identity2=pairingIdentity(cfg.dataDir,device,credentials);
      const account=await pairCanvasDevice({
        raw,dataDir:cfg.dataDir,identity:identity2,sourceCredential:credentials?.token,fetchImpl:feishu.fetchFor(base),
        confirm:async target=>(await dialog.showMessageBox(win,{
          type:'question',title:'确认连接画布',message:target.transferFrom?'将这台电脑换绑到另一个账号':`将这台电脑连接到${canvasLabel(base,target.tenantName)}`,
          detail:`${target.transferFrom?`原账号：${target.transferFrom.userName}（${target.transferFrom.userId}）\n`:''}目标账号：${target.userName?`${target.userName}（${target.userId}）`:target.userId}\n所属组织：${target.tenantName||target.tenantId}${target.transferFrom?'\n确认后，请原账号在「我的设备」批准，或由主管理在「管理控制台 → 设备管理」批准。':''}`,
          buttons:['取消',target.transferFrom?'申请换绑':'确认配对'],defaultId:0,cancelId:0,noLink:true,
        })).response===1,
        onTransferWait:state=>{
          const status=state==='approval'?'等待原账号或主管理批准':state==='busy'?'等待旧账号任务处理完毕':'正在重新连接画布';
          log(`设备换绑：${status}`);
        },
        beforeExchange:async()=>{
          const resume=await pauseCanvasWorkerForPairing();
          pairingExchange=true;
          return ()=>{pairingExchange=false;resume();};
        },
      });
      if(!account)return {ok:false,cancelled:true};
      log('画布配对成功，已保存设备凭据');
      let online=false;
      try{
        await stopCanvasWorker();
        worker=null;
        pairingExchange=false;
        if(!pool&&!starting)await start();
        if(pool?.signedIn)online=(await connectCanvas(pool))?.running===true;
        else if(canvasStartup){
          await Promise.race([canvasStartup,new Promise(resolve=>setTimeout(resolve,8000).unref())]);
          if(pool?.signedIn)online=(await connectCanvas(pool))?.running===true;
        }
      }catch(e){logError('画布已配对，但执行器暂未上线',e);}
      await notify(online?'info':'warning',
        online?'配对成功，执行器已上线':'已保存配对，执行器暂未上线',
        online?'可回画布「我的设备」查看在线和接单状态。':'请确认豆包工作已登录、连接器已启动，然后在画布「我的设备」检查在线状态。');
      return {ok:true,online};
    }catch(e){
      if(isBannedError(e)){await security.banned('画布拒绝这台电脑配对');return {ok:false,cancelled:true};}
      let message=e instanceof PairError?e.message:e?.userMessage?e.message:'画布配对未完成，请检查本机设备记录与网络后重试。';
      // 连不上线上画布时先确认飞书登录：没登录就按登录问题提示，不再让用户检查网络
      if(e instanceof PairError&&e.code==='NETWORK'&&isOnline(base)){
        await feishu.check();
        if(feishu.view().status!=='logged-in')message='画布要求飞书登录，请先在连接器里登录飞书，再回到画布重新发起连接。';
      }
      const code=e instanceof PairError?e.code:e?.userMessage?'LOGIN_REQUIRED':'LOCAL_ERROR';
      log.warn(`画布配对未完成：${code}${e.detail?`（${e.detail}）`:''}`);
      if(win&&!win.isDestroyed())await dialog.showMessageBox(win,{type:'warning',title:'画布配对',message,buttons:['知道了']});
      throw e;
    }finally{
      pairingExchange=false;
      pairingInProgress=false;
    }
  };

  function updateMenu(){
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {label:'Q金画布连接器',submenu:[{label:'关于 Q金画布连接器',role:'about'},{type:'separator'},{label:'隐藏',role:'hide'},{label:'退出 Q金画布连接器',role:'quit'}]},
      {label:'编辑',submenu:[{label:'撤销',role:'undo'},{label:'重做',role:'redo'},{type:'separator'},{label:'剪切',role:'cut'},{label:'复制',role:'copy'},{label:'粘贴',role:'paste'},{label:'全选',role:'selectAll'}]},
      {label:'窗口',submenu:[{label:'最小化',role:'minimize'},{label:'显示 Q金画布连接器',click:showMain},{label:'错误日志',accelerator:'CommandOrControl+Shift+L',click:()=>{showMain();win.webContents.send('connector:logs');}}]},
    ]));
  }
  function createWindow(){
    win=new BrowserWindow({
      ...(appIcon&&!appIcon.isEmpty()?{icon:appIcon}:{}),
      width:WIN_W,height:WIN_H,minWidth:WIN_W,minHeight:WIN_H,
      backgroundColor:'#141414',
      ...(process.platform==='darwin'?{titleBarStyle:'hiddenInset',trafficLightPosition:{x:16,y:16}}:{}),
      webPreferences:{preload:path.join(root,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true},
    });
    win.webContents.setZoomFactor(1);
    win.webContents.setVisualZoomLevelLimits(1,1);
    win.webContents.on('before-input-event',(event,input)=>{if((input.control||input.meta)&&['+','-','=','0'].includes(input.key))event.preventDefault();});
    win.loadFile(path.join(root,'../ui/index.html'));
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    win.webContents.on('will-navigate',e=>e.preventDefault());
    attachWebContents(win.webContents,'main');
    win.on('close',e=>{
      if(process.platform==='darwin'&&!app.quitting){e.preventDefault();win.hide();log.warn(formatShutdownSnapshot('主窗口关闭：已隐藏，应用未退出'));}
      else{
        if(!getShutdownReason().code)setShutdownReason('window-closed');
        log.warn(formatShutdownSnapshot('主窗口关闭'));
      }
    });
  }
  ipcMain.handle('connector',async(event,action,data)=>{
    if(event.sender!==win?.webContents)throw Error('非法窗口');
    switch(action){
      case 'snapshot':return snapshot();
      case 'toggle':if(starting)return snapshot();if(pool)await stop('user-toggle');else await start();return snapshot();
      case 'start':await start();return snapshot();
      case 'open-login':{
        const found=findApp({...cfg,app:''});
        if(found.app.name!=='豆包工作'||!found.binary||!fs.existsSync(found.binary))throw Error('请先安装豆包工作客户端并完成登录');
        const target=process.platform==='darwin'?found.binary.slice(0,found.binary.indexOf('.app/')+4):found.binary;
        const error=await shell.openPath(target);
        if(error)throw Error(error);
        return true;
      }
      case 'verify-login':{
        setBreadcrumb('verify doubao login');
        if(starting)return snapshot();
        if(!pool){await start();return snapshot();}
        starting=true;
        try{await pool.start();}catch(e){lastError=redact(e.message||'豆包登录验证失败');logError('豆包登录验证失败',e);throw e;}finally{starting=false;}
        return snapshot();
      }
      case 'pair':return handlePairLink(String(data||''));
      case 'feishu-login':await feishu.login({parent:win});return snapshot();
      case 'feishu-logout':await feishu.logout();return snapshot();
      case 'copy':clipboard.writeText(String(data));return true;
      case 'logs':return readDiagnosticLogs(data&&typeof data==='object'?data:{});
      case 'open-logs':{const opened=await shell.openPath(logDirectory());if(opened)logError('打开日志文件夹失败：'+opened);return !opened;}
      case 'copy-logs':clipboard.writeText(readDiagnosticLogs({}).text);return true;
      case 'download-logs':{
        const {canceled,filePath}=await dialog.showSaveDialog(win,{title:'下载错误日志',defaultPath:path.join(app.getPath('desktop'),diagnosticFileName(new Date(),{})),filters:[{name:'日志文件',extensions:['txt']}]});
        if(canceled||!filePath)return {canceled:true};
        const result=exportDiagnosticLogs(filePath,{});
        log('已导出错误日志');
        return {canceled:false,path:result.path,bytes:result.bytes};
      }
      default:throw Error('不支持的界面动作：'+action);
    }
  });

  createWindow();
  updateMenu();
  // 已经配对过线上画布时，启动后先看一眼飞书登录状态，界面上直接显示是否需要登录
  if(needLogin())void feishu.check();
  // 打开连接器就自动开始接单；豆包工作没安装时只提示，不报错退出。
  // 联调时可以设置 QJIN_CONNECTOR_NO_AUTOSTART=1，只打开界面、不驱动豆包工作。
  // 自保护检查通过后才开始接单；检查发现问题时程序已被删除并退出。
  const verified=security.verify();
  verified.then(ok=>{if(ok)security.schedule();}).catch(()=>{});
  if(!process.env.QJIN_CONNECTOR_NO_AUTOSTART){
    if(findApp({...cfg,app:''}).binary){
      verified.then(ok=>ok?start():null).catch(e=>{lastError=redact(e.message||'启动失败');});
    }else{
      lastError='未找到豆包工作，请先安装并登录后再启动。';
      logError(lastError);
    }
  }
  app.on('before-quit',()=>{
    if(!getShutdownReason().code)setShutdownReason('user-quit');
    app.quitting=true;
    pool?.close();
  });
  app.on('activate',revealWindow);
  if(pendingPairLink){const raw=pendingPairLink;pendingPairLink=undefined;verified.then(ok=>ok?handlePairLink(raw):null).catch(()=>{});}
}).catch(e=>{logError('主进程启动失败',e);});
