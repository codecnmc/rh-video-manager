import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { loadAssemblyFonts } from '../src/renderer/src/features/assembly/assembly-fonts.ts'

test('字幕字体按公共清单去重加载，空工程不等待字体', async () => {
  const requests: string[] = []
  const fontSet = { load: async (font: string) => { requests.push(font); return [{}] } }
  await loadAssemblyFonts(['song', 'song', 'sans'], fontSet)
  assert.deepEqual(requests, ['16px "SimSun"', '16px "Microsoft YaHei"'])
  requests.length = 0
  await loadAssemblyFonts([], fontSet)
  assert.equal(requests.length, 0)
})

test('字体缺失和加载失败不伪装成功，后续调用允许重新加载', async () => {
  await assert.rejects(loadAssemblyFonts(['song'], { load: async () => [] }), /字体未载入/)
  let attempts = 0
  const fontSet = { load: async () => { if (++attempts === 1) throw new Error('字体网络错误'); return [{}] } }
  await assert.rejects(loadAssemblyFonts(['song'], fontSet), /字体网络错误/)
  await loadAssemblyFonts(['song'], fontSet)
  assert.equal(attempts, 2)
})

test('CSS使用 Windows 本机字体，避免重复打包字体文件', async () => {
  const cssUrl = new URL('../src/renderer/src/features/assembly/assembly.css', import.meta.url)
  const css = await readFile(cssUrl, 'utf8')
  assert.ok(css.includes("local('SimSun')"))
  assert.ok(css.includes("local('Microsoft YaHei')"))
  assert.doesNotMatch(css, /\.otf/i)
})
