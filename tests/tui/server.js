import { Plugin } from '@opencode/plugin'
import { basename } from 'node:path'
import { log, probe } from './rpc.js'
export default Plugin.define({id:'novera-probe',async setup(ctx){
  if(!process.env.NOVERA_LAB)return
  const site=basename(ctx.location.directory)
  const reg=await ctx.rpc.register(probe,{async status({mode},call){
    log('read',site,mode,Object.keys(call))
    if(mode==='notify')await reg.events.emit('changed',{})
    if(mode==='slow')await new Promise(r=>setTimeout(r,700))
    return {count:site==='a'?11:site==='b'?22:0}
  }})
  await ctx.session.hook('context',()=>log('model'))
  log('server',site)
  return ()=>log('closed',site)
}})
