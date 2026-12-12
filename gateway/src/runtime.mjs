import fs from 'node:fs';import path from 'node:path';
export function configureRuntime(cfg,resources=process.resourcesPath,platform=process.platform){
 if(!resources)return cfg;
 const root=path.join(resources,'runtime'),suffix=platform==='win32'?'.exe':'';
 const result={...cfg,runtimePlatform:platform,nodeBinary:path.join(root,'node'+suffix),uvBinary:path.join(root,'uv'+suffix),ffprobeBinary:path.join(root,'ffprobe'+suffix)};
 for(const key of ['nodeBinary','uvBinary','ffprobeBinary'])if(!fs.existsSync(result[key]))throw Error('安装包运行组件缺失，请重新安装：'+path.basename(result[key]));
 return result;
}
