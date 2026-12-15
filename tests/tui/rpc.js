import { Rpc } from '@opencode/plugin/rpc'
import { appendFileSync } from 'node:fs'
export const log = (...args) => appendFileSync(process.env.NOVERA_LAB+'/trace',JSON.stringify(args)+'\n')
const empty={type:'object',properties:{},additionalProperties:false}
export const probe=Rpc.define({id:'novera-probe',methods:{status:{
  input:{...empty,properties:{mode:{type:'string'}},required:['mode']},
  output:{...empty,properties:{count:{type:'integer'}},required:['count']},errors:{}
}},events:{changed:{schema:empty}}})
