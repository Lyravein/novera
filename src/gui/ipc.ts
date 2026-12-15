import { Ipc } from '@opencode/plugin/gui'
import { Schema } from 'effect'

export const NoveraControlIpc = Ipc.define({
  id: 'novera.control',
  methods: {
    probe: {
      input: Schema.Struct({
        serverId: Schema.String,
        directory: Schema.String,
      }),
      output: Schema.Struct({
        available: Schema.Boolean,
        reason: Schema.String,
      }),
    },
    request: {
      input: Schema.Struct({
        serverId: Schema.String,
        directory: Schema.String,
        op: Schema.String,
        payloadJson: Schema.String,
      }),
      output: Schema.Struct({
        ok: Schema.Boolean,
        code: Schema.String,
        dataJson: Schema.String,
      }),
    },
  },
})
