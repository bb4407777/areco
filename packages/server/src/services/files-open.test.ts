// 「在 Finder 中打开」的路径解析：目录必须收（案件 tab 点案卷路径）、
// 文件照旧收，白名单外仍拒。此前 fileOpen 走 resolve（只收文件），点案卷必报「不是文件」。
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FileService } from './files'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'areco-files-open-'))
const inside = path.join(base, 'inside')
const outside = path.join(base, 'outside')
fs.mkdirSync(path.join(inside, '案卷'), { recursive: true })
fs.mkdirSync(outside, { recursive: true })
fs.writeFileSync(path.join(inside, '文书.pdf'), 'pdf')
fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')

const service = new FileService(() => [inside])

test('resolveAny 收目录', () => {
  assert.equal(service.resolveAny(path.join(inside, '案卷')), fs.realpathSync(path.join(inside, '案卷')))
})

test('resolveAny 收文件', () => {
  assert.equal(service.resolveAny(path.join(inside, '文书.pdf')), fs.realpathSync(path.join(inside, '文书.pdf')))
})

test('resolve 仍只收文件（预览链路不被放宽）', () => {
  assert.throws(() => service.resolve(path.join(inside, '案卷')), /不是文件/)
})

test('resolveAny 仍拒白名单外路径', () => {
  assert.throws(() => service.resolveAny(path.join(outside, 'secret.txt')), /路径不在允许范围内/)
})
