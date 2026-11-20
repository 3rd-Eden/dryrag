import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(value).digest('hex')
export const headPrefix = scope => 'dryrag:heads:' + digest(scope)
export const headKey = (scope, id) => headPrefix(scope) + ':' + digest(id)
export const revisionKey = (scope, id, revision) => 'dryrag:revisions:' + digest(scope) + ':' + digest(id) + ':' + revision
