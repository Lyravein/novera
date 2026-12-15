import { Plugin } from '@opencode/plugin/tui'
import { log, probe } from './rpc.js'
export default Plugin.define({id:'novera-probe-ui',setup(ctx){
  const root=process.env.NOVERA_LAB
  if(!root)return
  const client=ctx.client.rpc(probe)
  const ui=ctx.ui
  const unregister=ui.router.register({name:'novera',render:()=> <text>NoveraDashboard</text>})
  let revision=0
  async function read(site,mode){
    const ticket=++revision
    try {
      const result=await client.status({mode},{location:{directory:root+'/'+site}})
      log(ticket===revision?'current':'stale',site,mode,result)
    } catch(e){log('unavailable',mode,e.name)}
  }
  const off=client.events.on('changed',event=>{
    const site=event.location.directory.split('/').pop()
    log('event',site)
    if(site==='a')void read(site,'refresh')
  })
  ctx.keymap.layer(()=>({mode:'global',priority:10,commands:[{
    id:'novera.status',title:'NoveraOverview',palette:true,slash:{name:'novera',arguments:true},
    async run(input){
      log('command',input)
      if(input==='warm')await read('b','warm')
      else if(input==='race')await Promise.all([read('a','slow'),read('b','fast')])
      else if(input==='status'){
        await read('b','notify')
        await read('a','notify')
        ui.toast.show({message:'NoveraReady',variant:'success'})
      } else if(input?.includes('dialog')){
        const text=await ui.dialog.prompt({title:'NoveraInput'})
        log('input',text==='fixture')
        const yes=await ui.dialog.confirm({title:'NoveraConfirm',message:'Continue?'})
        log('confirm',yes===true)
      } else if(input?.includes('check'))await read('a','check')
      else ui.router.navigate({type:'plugin',name:'novera'})
    }
  },{id:'novera.back',bind:'ctrl+g',run:()=>{ui.router.navigate({type:'home'});log('back',ui.router.current().type)}}]}))
  log('ready')
  return ()=>{revision++;off();unregister();log('disposed')}
}})
