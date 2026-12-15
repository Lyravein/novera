import { appendFileSync } from 'node:fs'
export default {id:'novera.lab.ui',setup(){
  if(process.env.NOVERA_LAB)appendFileSync(process.env.NOVERA_LAB+'/events','VERSION tui\n')
}}
