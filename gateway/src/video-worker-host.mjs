import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const unpacked=rel=>fileURLToPath(new URL(rel,import.meta.url)).replace(/app\.asar([\\/])/,'app.asar.unpacked$1');
const defaultVideoWorker=unpacked('../direct/video-worker.mjs');
const defaultImageWorker=unpacked('../direct/image-worker.mjs');
// 一个连接池里，每种工作进程各有一个常驻宿主。
const hosts=new WeakMap();

export function resolveVideoWorker(cfg={}) {
  return cfg.videoWorker||defaultVideoWorker;
}

export function resolveImageWorker(cfg={}) {
  return cfg.imageWorker||defaultImageWorker;
}

function closeError(label,code,sig) {
  return Error(sig?`${label}进程已退出（${sig}）`:`${label}进程已退出${code==null?'':`（${code}）`}`);
}

export class VideoWorkerHost {
  constructor(pool,{worker=resolveVideoWorker(pool.cfg),label='视频直连'}={}) {
    this.pool=pool;
    this.worker=worker;
    this.label=label;
    this.child=null;
    this.pending=new Map();
    this.buffer='';
    this.starting=null;
    this.seq=0;
    this.disposed=false;
  }

  async run(command,payload,timeout) {
    if (this.pool.closed||this.disposed) throw Error('接口已停止');
    await this.ensureProcess();
    if (!this.child) throw Error('视频直连进程未能启动');
    const id=String(++this.seq);
    const timeoutMs=Number(timeout)||90000;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        try { this.child?.stdin.write(JSON.stringify({id,command:'abort'})+'\n'); } catch {}
        reject(Error('直连任务超时，请核对原任务，勿重复提交'));
      },timeoutMs+5000);
      this.pending.set(id,{resolve,reject,timer,command});
      try {
        this.child.stdin.write(JSON.stringify({id,command,payload,timeoutMs})+'\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async ensureProcess() {
    if (this.usable()) return;
    if (this.starting) return this.starting;
    this.starting=this.spawnWorker().finally(()=>{this.starting=null;});
    return this.starting;
  }

  usable() {
    return !!(this.child&&this.child.exitCode==null&&!this.child.killed);
  }

  async spawnWorker() {
    if (this.pool.closed||this.disposed) throw Error('接口已停止');
    const worker=this.worker;
    const child=spawn(this.pool.cfg.nodeBinary||'node',[worker,'serve'],{env:this.pool.env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    this.child=child;
    this.buffer='';
    this.pool.children?.add(child);
    let settled=false;
    let notify;
    const listening=new Promise((resolve,reject)=>{ notify={resolve,reject}; });
    const fail=(error)=>{
      if (settled) {
        this.flushPending(error);
        if (this.child===child) this.dropChild(child);
        return;
      }
      settled=true;
      this.flushPending(error);
      this.dropChild(child);
      notify.reject(error);
    };
    child.once('error',error=>fail(error));
    child.once('close',(code,sig)=>fail(closeError(this.label,code,sig)));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data',chunk=>{
      const text=String(chunk).trim();
      if (text) this.pool.log?.(text.slice(-65536));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      this.buffer+=chunk;
      let index;
      while ((index=this.buffer.indexOf('\n'))>=0) {
        const line=this.buffer.slice(0,index);
        this.buffer=this.buffer.slice(index+1);
        if (!line.trim()) continue;
        let message;
        try { message=JSON.parse(line); }
        catch {
          this.pool.log?.(this.label+'进程输出无法解析');
          continue;
        }
        if (message.event==='listening'&&!settled) {
          settled=true;
          notify.resolve();
          continue;
        }
        this.settle(message);
      }
    });
    await listening;
  }

  settle(message) {
    const pending=this.pending.get(String(message?.id??''));
    if (!pending) return;
    this.pending.delete(String(message.id));
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(JSON.stringify(message.result??null));
    else pending.reject(Error(message.error||'直连任务结果未知，请核对原任务，勿重复提交'));
  }

  flushPending(error) {
    for (const [id,pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  dropChild(child) {
    this.pool.children?.delete(child);
    if (this.child===child) this.child=null;
  }

  dispose() {
    this.disposed=true;
    const child=this.child;
    this.flushPending(Error('接口已停止'));
    if (child) {
      this.dropChild(child);
      try { child.kill('SIGTERM'); } catch {}
    }
  }
}

// 同一个连接池、同一个工作进程只建一个宿主；连接池关闭时一并停掉。
function workerHostFor(pool,worker,label) {
  let byWorker=hosts.get(pool);
  if (!byWorker) hosts.set(pool,byWorker=new Map());
  if (!byWorker.has(worker)) {
    const host=new VideoWorkerHost(pool,{worker,label});
    byWorker.set(worker,host);
    if (typeof pool.close==='function') {
      const previous=pool.close.bind(pool);
      pool.close=(...args)=>{
        host.dispose();
        return previous(...args);
      };
    }
  }
  return byWorker.get(worker);
}

export function videoWorkerFor(pool) {
  return workerHostFor(pool,resolveVideoWorker(pool.cfg),'视频直连');
}

export function imageWorkerFor(pool) {
  return workerHostFor(pool,resolveImageWorker(pool.cfg),'图片直连');
}

export function warmDirectVideoSession(pool) {
  return videoWorkerFor(pool).run('ready',{},90000).then(()=>{
    pool.log?.('视频直连已复用登录会话');
  }).catch(error=>{
    pool.log?.('视频直连会话预热未完成：'+(error?.message||error));
  });
}
