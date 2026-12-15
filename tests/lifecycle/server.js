import { Plugin } from '@opencode/plugin'
import { appendFileSync, existsSync } from 'node:fs'
import { basename } from 'node:path'

export default Plugin.define({id:'novera-lifecycle-probe', async setup(ctx) {
  const root = process.env.NOVERA_LAB
  if (!root) return
  const site = basename(ctx.location.directory)
  const log = (type, session, fields={}) => appendFileSync(root+'/events',
    JSON.stringify({site,type,session,...fields})+'\n')
  const types = `created forked moved agent.selected model.selected inbox.enqueued inbox.delivered
    inbox.cancelled synthetic execution.started execution.succeeded execution.failed execution.interrupted
    tool.called tool.success tool.failed retry.scheduled idle compaction.started compaction.ended compaction.failed`
    .split(/\s+/).map(t=>'session.'+t)
  let controller = new AbortController()
  const consume = async () => {
    for await (const e of ctx.event.subscribe({types,signal:controller.signal})) {
      const d=e.data
      log(e.type.slice(8),d.sessionID,{event:e.id,item:d.inboxID,call:d.id,executed:d.executed})
    }
  }
  consume().catch(()=>{if(!controller.signal.aborted) log('stream.error')})
  for (const name of ['prompt','context','compaction','generate','title','retry','experimental.idle']) {
    await ctx.session.hook(name,e=>{
      if(name==='prompt' && site==='a') {
        if(existsSync(root+'/pause')) controller.abort()
        else if(controller.signal.aborted) {
          controller=new AbortController()
          consume().catch(()=>log('stream.error'))
        }
      }
      log('hook.'+name,e.sessionID,{item:e.messageID,model:e.model?.id})
      if(name==='context' && existsSync(root+'/fault')) {
        try { throw new Error('lookup failed') } catch { log('skipped'); return }
      }
      if(name==='context') e.system.push({type:'text',text:'NOVERA_MARK_'+site})
    })
  }
  for (const name of ['execute.before','execute.after']) {
    await ctx.tool.hook(name,e=>log(name,e.sessionID,{call:e.id,status:e.status}))
  }
  await ctx.tool.transform(editor=>{
    for(const name of ['probe_ok','probe_error','probe_wait','probe_deny']) editor.add({
      name,description:'Synthetic fixture',input:{type:'object',properties:{},additionalProperties:false},
      async execute() {
        log('run.'+name)
        if(name==='probe_error') throw new Error('fixture')
        if(name==='probe_wait') await new Promise(resolve=>setTimeout(resolve,3000))
        return {content:'fixture'}
      }
    })
  })
  log('ready')
  return ()=>{controller.abort();log('closed')}
}})
