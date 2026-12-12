#!/usr/bin/env node
// 打包前把豆园准备好的运行组件（node、uv、ffprobe）复制过来，安装包里的子进程要用它们。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = process.env.BEAN_GARDEN_DIR ||
  path.join(root, '..', 'bean-garden-main', 'bean-garden-main');
const arch = process.argv.includes('--arch=x64') ? 'x64' : 'arm64';
const from = path.join(source, 'build', 'runtime', `darwin-${arch}`);
const to = path.join(root, 'build', 'runtime', `darwin-${arch}`);

if (!fs.existsSync(from)) throw new Error(`豆园里没有准备好的运行组件：${from}`);
fs.mkdirSync(to, { recursive: true });
for (const name of fs.readdirSync(from)) {
  const target = path.join(to, name);
  if (!fs.existsSync(target)) fs.copyFileSync(path.join(from, name), target);
}
console.log(`运行组件已就绪：${to}（${fs.readdirSync(to).join('、')}）`);
