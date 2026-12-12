const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('connector',{
  platform:process.platform,
  invoke:(action,data)=>ipcRenderer.invoke('connector',action,data),
  onLogs:callback=>ipcRenderer.on('connector:logs',()=>callback()),
});
