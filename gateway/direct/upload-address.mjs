// Only upload destinations actually returned by Doubao's signed upload service.
const allowedHost=/^(?:tos-[a-z0-9-]+\.(?:snssdk|bytedancevod)\.com|[a-z0-9-]+\.vodupload\.com|tos-d-x-lf\.douyin\.com)$/i;
export function uploadAddress(host,uri){
 if(typeof host!=='string'||!allowedHost.test(host))throw Error('豆包返回未兼容的上传节点：'+(typeof host==='string'?host.slice(0,120):'缺少主机'));
 if(typeof uri!=='string'||!/^[a-zA-Z0-9_./-]+$/.test(uri)||uri.split('/').some(p=>!p||p==='.'||p==='..'))throw Error('豆包返回无效的上传资源路径');
 return new URL(`/upload/v1/${uri}`,`https://${host}`);
}
