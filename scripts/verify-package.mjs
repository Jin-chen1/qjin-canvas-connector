#!/usr/bin/env node
// 安装包生成后的核对：程序里没有留下可读的源码、程序包之外的文件与校验值一致、保险丝开关是发布时的状态。
// 任何一项不满足都以非零状态结束，这样的安装包不能发出去。
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = path.join(root, 'dist/mac-arm64', 'Q金画布连接器.app');
const resources = path.join(app, 'Contents/Resources');
// 这些注释只存在于源码里，混淆后不应再出现
const sourceMarkers = ['画布执行器：从豆包工作同步技能', '连接器自保护', '豆包工作无限画布图片任务的参数和结果整理'];
const sentinel = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
// 0 允许当作普通脚本运行、2 允许 NODE_OPTIONS、3 允许调试参数、4 校验程序包完整性、5 只从程序包加载
const expectedFuses = {0: '0', 2: '0', 3: '0', 4: '1', 5: '1'};

const problems = [];
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

if (!fs.existsSync(path.join(resources, 'app.asar'))) {
  console.error('找不到 app.asar，请先执行 npm run build:mac');
  process.exit(1)
}

// 1. 程序里没有可读的源码
const asar = fs.readFileSync(path.join(resources, 'app.asar'))
const shipped = [asar]
const walk = dir => {
  if (!fs.existsSync(dir)) return
  for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(p)
    else if (/\.(mjs|cjs|js|html)$/.test(ent.name)) shipped.push(fs.readFileSync(p))
  }
}
walk(path.join(resources, 'app.asar.unpacked'))
for (const marker of sourceMarkers) {
  if (shipped.some(buf => buf.includes(marker))) problems.push(`安装包里还能读到源码注释：${marker.slice(0, 16)}`)
}

// 2. 程序包之外的文件与打包时记录的校验值一致（记录在 desktop/integrity.json）
let checked = 0
try {
  const require = createRequire(import.meta.url)
  const manifest = JSON.parse(require('@electron/asar').extractFile(path.join(resources, 'app.asar'), 'desktop/integrity.json').toString('utf8'))
  for (const [name, expected] of Object.entries(manifest)) {
    checked++
    const file = path.join(resources, 'app.asar.unpacked', name)
    if (!fs.existsSync(file) || sha256(file) !== expected) problems.push(`程序包之外的文件与校验值不一致：${name}`)
  }
} catch (error) {
  problems.push(`无法核对程序包之外的文件：${error.message}`)
}

// 3. 保险丝开关
const framework = path.join(app, 'Contents/Frameworks/Electron Framework.framework/Electron Framework')
const binary = fs.readFileSync(framework)
const at = binary.indexOf(sentinel)
// 固定开头的 32 个字符之后依次是：版本号（1 个字节，当前为 1）、开关个数（1 个字节）、各个开关的取值（各 1 个字节，0 或 1）
const head = at < 0 ? null : binary.subarray(at + 32, at + 32 + 34)
const count = head ? head[1] : 0
const bits = head && count >= 6 && at + 32 + 2 + count <= binary.length ? binary.subarray(at + 34, at + 34 + count).toString('latin1') : ''
if (!/^[01]+$/.test(bits)) { console.error('未通过：没有读到保险丝开关'); process.exit(1) }
console.log(`保险丝取值：${bits || '未读到'}`)
if (!bits) problems.push('没有读到保险丝开关，无法确认状态')
for (const [index, expected] of Object.entries(expectedFuses)) {
  if (bits[index] !== expected) problems.push(`保险丝第 ${Number(index) + 1} 项应为 ${expected}，实际为 ${bits[index] ?? '无'}`)
}

// 4. 程序包的完整性校验值已写进 Info.plist
const plist = fs.readFileSync(path.join(app, 'Contents/Info.plist'), 'utf8')
if (!plist.includes('ElectronAsarIntegrity')) problems.push('Info.plist 里没有程序包完整性校验值')

for (const problem of problems) console.error('未通过：' + problem)
if (problems.length) process.exit(1)
console.log(`核对通过：安装包内没有可读源码，程序包之外的 ${checked} 个文件与校验值一致，保险丝状态正确`)
