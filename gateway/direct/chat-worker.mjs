import {DesktopSession,directChat} from './dist/session-probe.mjs';
const s=new DesktopSession({profile:'Default'});
try{
 const chunks=[];for await(const b of process.stdin)chunks.push(b);const input=JSON.parse(Buffer.concat(chunks).toString()||'{}');await s.ready();
 if(process.argv[2]==='models'){const catalog=await s.models();console.log(JSON.stringify([...catalog.values()].map(m=>({id:m.id,label:m.name,efforts:Object.keys(m.levels)}))));}
 else{
  const body={...input,stream:true};const r=await directChat(s,'https://www.doubao.com/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  if(!r.ok)throw Error((await r.json()).error?.message||'聊天接口调用失败');let buf='',done=false;const decoder=new TextDecoder();
  for await(const chunk of r.body){buf+=decoder.decode(chunk,{stream:true});let i;while((i=buf.indexOf('\n\n'))>=0){const event=buf.slice(0,i);buf=buf.slice(i+2);for(const line of event.split('\n')){if(!line.startsWith('data: '))continue;const data=line.slice(6);if(data==='[DONE]'){done=true;continue;}const v=JSON.parse(data);if(v.error)throw Error(v.error.message);const c=v.choices?.[0];if(c)console.log(JSON.stringify({delta:c.delta||{},finish:c.finish_reason}));}}}
  if(!done)throw Error('聊天接口数据流提前中断');console.log(JSON.stringify({done:true}));
 }
}catch(e){console.error(e.message);process.exitCode=1;}
