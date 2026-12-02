/** 构建入口：打包浏览器脚本和样式，生成本地服务托管的静态资源。 */

import { mkdir, copyFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });

const result = await Bun.build({
  entrypoints: ['src/main.tsx'],
  outdir: 'dist',
  target: 'browser',
  minify: true,
  sourcemap: 'external',
});

if (!result.success) {
  console.error(result.logs);
  process.exit(1);
}

await copyFile('src/style.css', 'dist/style.css');
await copyFile('src/index.html', 'dist/index.html');
console.log('Built RiskPilot frontend.');
