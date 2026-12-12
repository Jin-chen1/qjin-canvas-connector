#!/usr/bin/env node
// 对外发布前的处理：把源码混淆后放进 dist/protected-src，安装包只从这个目录打包（package.json 里的 directories.app）。
// 不改动项目里的源码。做法与豆园的 scripts/protect-sources.mjs 一致，另外多做三件事：
// 1. 把 desktop/build-flag.mjs 里的 RELEASE_BUILD 改成 true，自保护检查只在发布包里生效；
// 2. 记录程序包之外各个文件的校验值（desktop/integrity.json），运行时据此发现这些文件被改动；
// 3. 不带入 __pycache__ 这类开发时留下的文件。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import JavaScriptObfuscator from 'javascript-obfuscator';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist/protected-src');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
// 这些位置的文件在 package.json 的 build.asarUnpack 里，会原样放在程序包之外
const unpacked = pkg.build.asarUnpack.map(pattern => pattern.replace(/\/\*\*$/, ''));
const vendorPrefix = 'gateway/direct/scripts/vendor/';

const jsOpts = {
  compact: true,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: true,
  renameProperties: false,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.6,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 1,
  splitStrings: false,
  selfDefending: false,
  sourceMap: false,
  deadCodeInjection: false,
  transformObjectKeys: false,
  stringArrayIndexShift: true,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayWrappersCount: 2,
  stringArrayWrappersChainedCalls: true,
  disableConsoleOutput: false,
  debugProtection: false,
  ignoreImports: true,
}

function shortLiterals(code) {
  const found = new Set()
  const re = /(['"])((?:\\.|(?!\1).){1,2})\1/g
  let m
  while ((m = re.exec(code))) {
    try {
      const v = JSON.parse('"' + m[2].replace(/"/g, '\\"') + '"')
      if (typeof v === 'string' && v.length > 0 && v.length < 3) found.add(v)
    } catch {}
  }
  return [...found]
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function obfuscateJs(code) {
  return JavaScriptObfuscator.obfuscate(code, {
    ...jsOpts,
    target: 'node',
    forceTransformStrings: shortLiterals(code).map(escapeRe),
  }).getObfuscatedCode()
}

function walk(dir, acc = []) {
  for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
    if (ent.name === '__pycache__') continue
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(p, acc)
    else acc.push(p)
  }
  return acc
}

// 保留脚本开头的依赖声明（uv 靠它安装依赖），其余内容压缩后运行
function pythonMetadataEnd(source) {
  const marker = '# ///'
  const end = source.indexOf(marker, marker.length)
  return end < 0 ? -1 : end + marker.length
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

fs.rmSync(outDir, {recursive: true, force: true})
fs.mkdirSync(outDir, {recursive: true})

fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({
  name: pkg.name, version: pkg.version, private: true, type: 'module', main: pkg.main,
}, null, 2) + '\n')

const unpackedPaths = unpacked.map(rel => path.join(outDir, rel))
const isUnpacked = file => unpackedPaths.some(dir => file === dir || file.startsWith(dir + path.sep))

let obfuscated = 0
let packed = 0
for (const rel of ['desktop', 'gateway']) {
  for (const file of walk(path.join(root, rel))) {
    const name = path.basename(file)
    const relPath = path.relative(root, file)
    const dest = path.join(outDir, relPath)
    const write = text => {
      fs.mkdirSync(path.dirname(dest), {recursive: true})
      fs.writeFileSync(dest, text)
    }
    if (relPath.startsWith(vendorPrefix) || name.endsWith('.json')) {
      write(fs.readFileSync(file))
      continue
    }
    if (name.endsWith('.py')) {
      const code = fs.readFileSync(file, 'utf8')
      const end = pythonMetadataEnd(code)
      if (end < 0) throw new Error(`${relPath} 开头没有脚本依赖声明，无法压缩`)
      write(code.slice(0, end) + '\nimport zlib,base64\nexec(compile(zlib.decompress(base64.b64decode(' +
        JSON.stringify(deflateSync(Buffer.from(code.slice(end))).toString('base64')) +
        ')),"<qjin-session>","exec"))\n')
      packed++
      continue
    }
    if (!/\.(mjs|cjs|js)$/.test(name)) continue
    let code = fs.readFileSync(file, 'utf8')
    if (relPath === 'desktop/build-flag.mjs') {
      const marked = code.replace('export const RELEASE_BUILD = false;', 'export const RELEASE_BUILD = true;')
      if (marked === code) throw new Error('desktop/build-flag.mjs 的写法变了，找不到 RELEASE_BUILD')
      code = marked
    }
    // 会话探测脚本很大，只做压缩和变量改名，避免启动变慢
    const heavy = name !== 'session-probe.mjs'
    write(heavy ? obfuscateJs(code) : JavaScriptObfuscator.obfuscate(code, {
      compact: true, controlFlowFlattening: false, stringArray: false, renameGlobals: false,
      sourceMap: false, disableConsoleOutput: false, ignoreImports: true,
    }).getObfuscatedCode())
    obfuscated++
  }
}

// 程序包之外的文件逐个记录校验值；这份记录放在程序包里面，改动它需要连程序包一起改
const manifest = {}
const manifestFiles = unpackedPaths
  .flatMap(target => (fs.statSync(target).isDirectory() ? walk(target) : [target]))
  .sort()
for (const file of manifestFiles) {
  manifest[path.relative(outDir, file).split(path.sep).join('/')] = sha256(file)
}
fs.writeFileSync(path.join(outDir, 'desktop/integrity.json'), JSON.stringify(manifest, null, 2) + '\n')

// 界面原本是一个带内联脚本的网页；混淆成一个启动脚本，打开网页时再写出原内容
const html = fs.readFileSync(path.join(root, 'ui/index.html'), 'utf8')
fs.mkdirSync(path.join(outDir, 'ui'), {recursive: true})
fs.writeFileSync(path.join(outDir, 'ui/boot.js'),
  JavaScriptObfuscator.obfuscate(`document.open();document.write(${JSON.stringify(html)});document.close();`, {
    ...jsOpts, target: 'browser',
  }).getObfuscatedCode())
fs.writeFileSync(path.join(outDir, 'ui/index.html'),
  '<!DOCTYPE html><html lang="zh-Hans-CN"><head><meta charset="utf-8"><title>Q金画布连接器</title></head><body><script src="./boot.js"></script></body></html>\n')

console.log(`已混淆 ${obfuscated} 个脚本，压缩 ${packed} 个 Python 脚本，记录 ${Object.keys(manifest).length} 个程序包外文件的校验值`)
console.log('protected-src ready', outDir)
