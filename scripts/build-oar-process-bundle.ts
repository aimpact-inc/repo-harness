// Build only OAR's pinned built-in process adapters. RH owns Pi through its
// existing process adapter. The published runtime never imports the dev SDK.
import { builtinModules } from 'node:module';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(import.meta.dir, '..');
const dist = join(root, 'dist');
const oarEntry = realpathSync(fileURLToPath(import.meta.resolve('@botiverse/oar')));
const oarDist = dirname(oarEntry), oarRoot = dirname(oarDist);
const oar = JSON.parse(readFileSync(join(oarRoot, 'package.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (oar.name !== '@botiverse/oar' || oar.version !== manifest.devDependencies?.[oar.name]) throw new Error('OAR build requires the exact dev pin');

// The pinned upstream composition is authoritative. Extract only its static
// default registry declaration; a changed composition fails the build rather
// than falling back to the SDK root (which imports optional in-process SDKs).
const official = readFileSync(oarEntry, 'utf8');
const declaration = /export const defaultRuntimes = new RuntimeRegistry\(\[([^\]]*)\]\);/u.exec(official)?.[1];
if (!declaration) throw new Error('OAR default registry shape changed');
const all = declaration.split(',').map(item => item.trim()).filter(Boolean);
if (all.length !== new Set(all).size || !all.includes('piRuntime')) throw new Error('OAR default registry changed');
const adapters = all.filter(symbol => symbol !== 'piRuntime').map(symbol => {
  if (!/^[a-z][A-Za-z0-9]*Runtime$/u.test(symbol)) throw new Error('Unexpected OAR registry symbol');
  const source = new RegExp(`^import \\{ ${symbol} \\} from "(\\./runtimes/[a-z0-9-]+/index\\.js)";$`, 'mu').exec(official)?.[1];
  if (!source) throw new Error('OAR default runtime import changed');
  return { symbol, source: join(oarDist, source) };
});
const registry = adapters.map(adapter => adapter.symbol).join(', ');
const entry = [
  `import { RuntimeRegistry } from ${JSON.stringify(join(oarDist, 'registry.js'))};`,
  ...adapters.map(({symbol,source}) => `import { ${symbol} } from ${JSON.stringify(source)};`),
  `export const defaultRuntimes = new RuntimeRegistry([${registry}]);`,
  "if (defaultRuntimes.list().some(runtime => runtime.execution !== 'process')) throw new Error('Unexpected non-process OAR adapter');",
  `export { appRequestKind, approvalOf, initialSessionView, reduceSessionView, promptAndWait } from ${JSON.stringify(join(oarDist,'observe/index.js'))};`,
  `export { installedSessionCapabilities } from ${JSON.stringify(join(oarDist,'capabilities.js'))};`,
].join('\n');

// RH does not render provider logos. Keep upstream display names and exclude
// third-party artwork from the shipped graph rather than shipping its assets.
const brandPath = realpathSync(join(oarDist, 'brands.js'));
const { runtimeBrands } = await import(pathToFileURL(brandPath).href);
const names = Object.fromEntries(Object.entries(runtimeBrands as Record<string, {name:string}>).map(([id,brand]) => [id,{name:brand.name,icon:null}]));
const brands = `export const runtimeBrands = ${JSON.stringify(names)}; export const runtimeBrandIcon = () => null;`;

const metadataFile = /^(licen[sc]e|copying|copyright|notice|unlicense|third[-_]party)/iu;
const licenseText = /^(licen[sc]e|copying|unlicense)/iu;
function packageRoot(path: string): string | null {
  let dir = dirname(realpathSync(path));
  while (dir !== dirname(dir)) {
    const parent = dirname(dir);
    if (basename(parent)==='node_modules' || (basename(parent).startsWith('@') && basename(dirname(parent))==='node_modules'))
      return existsSync(join(dir,'package.json')) ? dir : null;
    dir = dirname(dir);
  }
  return null;
}
function licenseNotice(packages: readonly string[]): string {
  return [
    'OAR process adapter bundle; RH uses display names only, no brand artwork.',
    ...packages.map(dir => {
      const pkg = JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
      const files = readdirSync(dir).filter(name=>metadataFile.test(name)&&statSync(join(dir,name)).isFile()).sort();
      if (!files.some(name => licenseText.test(name) && readFileSync(join(dir,name),'utf8').trim())) throw new Error(`OAR bundled dependency has no license text: ${pkg.name}`);
      return [`=== ${pkg.name}@${pkg.version} (${pkg.license}) ===`, ...files.flatMap(name=>[`--- ${name} ---`, readFileSync(join(dir,name),'utf8')])].join('\n');
    }),
  ].join('\n\n')+'\n';
}
mkdirSync(dist,{recursive:true});
const scratch = mkdtempSync(join(dist,'.oar-build-'));
try {
  const source = join(scratch,'entry.ts');
  writeFileSync(source,entry);
  const result = await Bun.build({
    entrypoints:[source], outdir:scratch, naming:'oar-process.js', target:'node', format:'esm',
    packages:'bundle', sourcemap:'none', minify:{whitespace:true}, metafile:true, absPaths:['metafile'],
    plugins:[{name:'omit-provider-artwork',setup(build){
      build.onLoad({filter:/brands\.js$/u},args=>realpathSync(args.path)===brandPath?{contents:brands,loader:'js'}:undefined);
    }}],
  });
  if (!result.success || !result.metafile) throw new Error('OAR process bundle failed');
  const meta = result.metafile;
  const outputs = Object.values(meta.outputs) as {inputs:Record<string,{bytesInOutput:number}>,imports:{path:string,external?:boolean}[]}[];
  const builtins = new Set([...builtinModules,...builtinModules.map(name=>`node:${name}`)]);
  if (outputs.length!==1 || outputs.some(output=>output.imports.some(item=>item.external&&!builtins.has(item.path)))) throw new Error('OAR bundle has an unexpected external dependency');
  const packages = new Set<string>();
  for (const [path,input] of Object.entries(outputs[0]!.inputs)) {
    if (input.bytesInOutput===0 || path===source) continue;
    if (!existsSync(path)) throw new Error('OAR contributing input is missing');
    const dir=packageRoot(path);
    if (!dir) throw new Error('OAR contributing input has no package');
    packages.add(dir);
  }
  if (!packages.has(oarRoot)) throw new Error('OAR dependency graph unavailable');
  const sorted=[...packages].sort((a,b)=>a.localeCompare(b));
  const notice=licenseNotice(sorted);
  const file=join(scratch,'oar-process.js');
  if (readFileSync(file,'utf8').includes('data:image/svg+xml')) throw new Error('Unexpected OAR brand artwork');
  if (sorted.some(dir=>/node_modules[\\/](?:@earendil-works[\\/](?:pi-ai|pi-coding-agent|pi-durable|chord)|@botiverse[\\/]bottega|@cursor[\\/]sdk)(?:[\\/]|$)/u.test(dir))) throw new Error('Unexpected optional OAR SDK dependency');
  writeFileSync(join(scratch,'oar-process-NOTICE.txt'),notice);
  renameSync(file,join(dist,'oar-process.js'));
  renameSync(join(scratch,'oar-process-NOTICE.txt'),join(dist,'oar-process-NOTICE.txt'));
  console.log(`OAR ${oar.version}: ${adapters.length} process adapters, ${packages.size} bundled packages`);
} finally { rmSync(scratch,{recursive:true,force:true}); }
