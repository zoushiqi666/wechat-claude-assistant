// SDK 打包进安装包，最终用户无需 npm 安装依赖。
const fs = require('node:fs'), path = require('node:path');
const out = 'dist/app/payload';
const result = require('esbuild').buildSync({
  stdin: { contents: "export {createLeanHostClient} from '@getpaseo/client/node/lean';", resolveDir: __dirname },
  bundle: true, platform: 'node', target: 'node24', format: 'cjs', minify: true, legalComments: 'inline',
  outfile: path.join(out, 'paseo-sdk.cjs'), metafile: true,
});
const roots = [...new Set(Object.keys(result.metafile.inputs).map(f => f.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean))].sort();
const notices = roots.map(folder => {
  const { name, version, license } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json')));
  const files = fs.readdirSync(folder).filter(f => /^(LICENSE|NOTICE|COPYING)(\..*)?$/i.test(f));
  if (!files.length) throw new Error('Missing package license: ' + name);
  return [name+' '+version+' ('+license+')', ...files.map(f=>fs.readFileSync(path.join(folder,f),'utf8'))].join('\n');
});
fs.writeFileSync(path.join(out, 'NOTICE.txt'), notices.join('\n\n'));
