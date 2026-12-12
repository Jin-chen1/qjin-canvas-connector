// Built-in deterministic recipe. This does not invoke a chat model, Agent or skill runner.
export const DIRECT_REMAKE_SKILL = 'viral-video-oneclick'
export function directSkillPrompt(task, {hasVideo=false, hasImages=false, resuming=false}={}) {
 if(task.skillId!==DIRECT_REMAKE_SKILL) throw Error('直连暂不支持这个技能：'+task.skillId+'；不会转交 Agent')
 if(!hasVideo&&!resuming) throw Error('一键复刻需要参考视频；商品图片可选，请先添加参考视频')
 const request=String(task.prompt||'').trim()
 const dialogue=String(task.dialogueText||'').trim()
 return [
  '以所附参考视频为主要依据，直接生成一条新的视频。',
  '参考原视频的镜头顺序、构图、人物动作、运镜、节奏和场景，按下面的用户要求完成替换或调整。用户要求优先于参考视频中与之冲突的内容。',
  request?'用户要求：\n'+request:'用户要求：复刻参考视频的内容和表现方式。',
  hasImages?'所附图片是替换产品的外观参考，按用户要求将目标产品融入相应镜头。':'没有提供商品图片；依据用户文字要求呈现目标产品，不要把参考视频中的旧产品当作替换结果。',
  dialogue?'用户提供的台词：\n'+dialogue:'未另行提供台词时，参考原视频的口播表现，涉及替换产品的内容按用户要求相应调整。',
  '输出新生成的完整视频，不要把参考素材原文件作为生成结果。'
 ].join('\n\n')
}
export function listDirectSkills() {
 return [{externalId:DIRECT_REMAKE_SKILL,name:'一键复刻爆款视频',description:'参考视频＋用户要求直接生成；商品图片可选。不调用聊天 Agent。',meta:{model:'seedance-2.5',ratio:'9:16',duration:30,slots:['referenceVideo','referenceImage'],supportsOverrides:true}}]
}
