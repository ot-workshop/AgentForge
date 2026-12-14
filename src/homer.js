// #流水线:#58 (AG-1): the project's butler, server side.
//
//   homerContext(rootDir)   what this version is: the deployed sha, the node kinds,
//                           the examples, the last few runs — all read, nothing kept
//   homerPrompt(rootDir, { version, context, question })  the task book (prompts/homer.md)
//   askHomer({ rootDir, question, run, spawn, timeoutMs })  one question, one answer:
//                           claude's `result` text, the sources it could be held to,
//                           and the runtime's own report (with usage when it gives one)
//   appendChat / readChat   the conversation in `.forge/homer/<session>.jsonl`
//
// The butler only reads: it never writes a flow, never starts a run, and the model
// runs with no write permission — its product is the text it prints.
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { parseYaml } from './yamlish.js';
import { structuredError } from './errors.js';
import { scanBlocks } from './canvas-api.js';
import { validateFlow } from './validate.js';
import { usageOf } from './runtime/design.js';

export const HOMER_SPEC = 'agents/homer.yaml';
export const HOMER_PROMPT = 'prompts/homer.md';
export const HOMER_CONTEXT_DOC = 'prompts/homer-context.md';
export const HOMER_PIPELINE_PROMPT = 'prompts/homer-pipeline.md';
export const DEFAULT_SESSION = 'default';
export const MAX_SESSION = 60;
// #流水线:#62 (shangxinha eb3071b3, 「慢就慢一点」): the model call's own limit is ten
// minutes, not 90 s — a long question may take minutes, and the answer is worth waiting
// for. The page gives up just before this (ui/canvas.js) so it shows the server's words.
const TIMEOUT_MS = 10 * 60_000;

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

// Markdown → its `#`/`##`/`###` headings with the first line under each: enough to
// say "docs/x.md 的「y」" without shipping the whole document to the model.
export function headings(md) {
  const out = [];
  let cur = null;
  for (const line of String(md ?? '').split('\n')) {
    const m = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
    if (m) { cur = { level: m[1].length, title: m[2].replace(/[`*]/g, '') , first: '' }; out.push(cur); continue; }
    if (cur && !cur.first && line.trim() && !line.trim().startsWith('|')) cur.first = line.trim().replace(/[`*]/g, '').slice(0, 160);
  }
  return out;
}

// The generated context text: deterministic from the files, so `--check` can compare.
// The README's own sentence about starting the project: the paragraph (a bullet, or
// a wrapped line) that names `forge.js serve`, folded to one line.
export function startLine(readme) {
  const lines = String(readme ?? '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/node\s+bin\/forge\.js\s+serve/.test(lines[i])) continue;
    // the README wraps each bullet in a list; a continuation line is one that is
    // indented past the bullet (a new bullet or a heading starts with `- ` or `#`)
    const parts = [lines[i]];
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) break;
      if (/^\s*(?:[-*+]\s+|#|\d+\.\s+)/.test(lines[j])) break;
      parts.push(lines[j]);
    }
    // up to the end of the sentence that names the command — the rest of the bullet
    // is about the canvas, not about starting (one line, still the README's words)
    const text = parts.join(' ').replace(/`/g, '').replace(/\s+/g, ' ').trim();
    const at = text.indexOf('node bin/forge.js serve');
    const tail = text.slice(Math.max(0, at));
    const stop = tail.search(/\.\s/);
    return stop > 0 ? tail.slice(0, stop + 1) : tail;
  }
  return null;
}

// a first line is one line: literal newlines are joined and runs of blanks folded,
// so the generated file never carries trailing whitespace (git diff --check, 员工一号)
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// The example's own first paragraph after its title: its headings are skipped (they
// are the path, not the use), quoting folded, the first sentence block kept whole.
// A head `#` title is the path (`# 每日新闻（examples/daily-news/）`) and repeats the
// row; a `#` heading inside the paragraph is its sub-heading and stays as a label.
export function examplePurpose(md, name = null) {
  const text = String(md ?? '');
  const lines = text.split('\n');
  if (!text.trim()) return null;
  // the first line is its title (a heading, or the name); the paragraph after it is
  // the use. Headings inside the paragraph are sub-headings and stay as labels.
  let start = 0;
  if (/^\s*#/.test(lines[0] ?? '') || (name && oneLine(lines[0]) === name)) start = 1;
  const out = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { if (out.length) break; continue; }
    if (/^(?:---|\||>)/.test(line.trim())) { if (out.length) break; continue; }
    out.push(line.trim());
  }
  // a heading that ends in '：' hands its own line over to the next one (join them with
  // the heading's colon, not a '；')
  const parts = out.map((l) => oneLine(l.replace(/\*\*/g, '').replace(/`/g, '').replace(/^[-*+]\s+/, '')));
  const joined = [];
  for (const part of parts) {
    if (!part || (name && part === name)) continue;
    const last = joined.length - 1;
    if (last < 0) { joined.push(part); continue; }
    if (joined[last].endsWith('：')) joined[last] = `${joined[last]}${part.replace(/^\s*[（(]\s*/, '')}`;
    else if (/(?:[。！？；]|；)$/.test(joined[last])) joined[last] = `${joined[last]}${part}`;
    else joined[last] = `${joined[last]}；${part}`;
  }
  return joined.length ? joined.at(-1) : null;
}

// The leading `#` comments of a flow file, joined to one line (its own words when the
// example has no README).
export function flowComment(yaml, name = null) {
  const out = [];
  for (const line of String(yaml ?? '').split('\n')) {
    if (/^\s*$/.test(line)) { if (out.length) break; continue; }
    if (!/^\s*#/.test(line)) break;
    out.push(line.replace(/^\s*#\s?/, ''));
  }
  const lines = out.map((l) => oneLine(l.replace(/`/g, ''))).filter((l) => l && !(name && l === name));
  return lines.join('；') || null;
}

// #64 (员工一号): each example's steps as a contract — node → what it produces → who
// binds it, read from the example's own flow (never hand-copied), so a multi-step flow
// that ends in publish/write/judge stops losing its tail. For a block step the outputs
// come from the block it uses; for a plain step from its `outputs:`.
export function exampleContracts(projectDir) {
  const root = path.resolve(projectDir);
  const exRoot = path.join(root, 'examples');
  const out = [];
  if (!fs.existsSync(exRoot)) return out;
  for (const name of fs.readdirSync(exRoot).sort()) {
    const flows = path.join(exRoot, name, 'flows');
    if (!fs.existsSync(flows)) continue;
    const files = fs.readdirSync(flows).filter((f) => /\.ya?ml$/.test(f)).sort();
    if (!files.length) continue;
    const f = files[0];
    let doc = null;
    try { doc = parseYaml(fs.readFileSync(path.join(flows, f), 'utf8'), f); } catch { doc = null; }
    if (!doc || !Array.isArray(doc.nodes)) continue;
    // who binds an output: a `with` on a later node naming `{{<node>.<output>}}` or `{{<node>}}`
    const steps = [];
    for (const n of doc.nodes) {
      if (!n || n.type === 'start') continue;
      const block = /^block:([a-z][a-z0-9-]*)@([0-9]+)$/.exec(n.uses ?? '');
      let outs = [];
      let required = [];
      if (block) {
        const bf = path.join(root, 'blocks', block[1], `v${block[2]}.yaml`);
        try {
          const b = parseYaml(fs.readFileSync(bf, 'utf8'), bf);
          outs = Object.entries(b.outputs ?? {}).map(([k, v]) => `${k}:${v?.type ?? '?'}`);
          required = Object.entries(b.inputs ?? {}).filter(([, v]) => v?.required !== false).map(([k]) => k);
        } catch { outs = []; }
      } else if (n.outputs && typeof n.outputs === 'object') {
        outs = Object.entries(n.outputs).map(([k, v]) => `${k}:${v?.type ?? '?'}`);
      }
      const consumedBy = [];
      for (const m of doc.nodes) {
        if (!m || m === n || !m.with || typeof m.with !== 'object') continue;
        for (const [k, v] of Object.entries(m.with)) {
          if (new RegExp(`\\{\\{\\s*${String(n.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.[^}]*)?\\s*\\}\\}`).test(String(v))) consumedBy.push(`${m.id}.${k}`);
        }
      }
      for (const e of doc.edges ?? []) {
        if (e?.from === n.id && e.on) consumedBy.push(`${e.to}（${e.on.status === 'fail' ? '失败' : '通过'}时走）`);
      }
      const testRef = n.type === 'judge' && typeof n.test?.from === 'string' ? n.test.from : null;
      steps.push({ id: n.id, kind: block ? n.uses : n.type ?? '?', outputs: outs, required, consumedBy, testFrom: testRef });
    }
    out.push({ name, file: `examples/${name}/flows/${f}`, steps });
  }
  return out;
}

// #63 (员工一号): the real material the flow maker needs — every block's ref, title,
// declared inputs (with type) and outputs, from the same `scanBlocks` the canvas uses,
// plus the blocks the examples' own flows actually use (their ref resolves inside the
// example; named here so the flow maker can say "this is the example's step" instead of
// reaching for block:build@1 / block:verify@1, which are real but for code work).
// The example flows a block is a step of (`examples/<name>/flows/*.yaml` naming it) — what
// the inventory marks `用于示例 <name>`, and what `/homer/context` says the same way.
export function blocksByExample(projectDir) {
  const out = new Map();
  const exRoot = path.join(path.resolve(projectDir), 'examples');
  if (!fs.existsSync(exRoot)) return out;
  for (const name of fs.readdirSync(exRoot).sort()) {
    const flows = path.join(exRoot, name, 'flows');
    if (!fs.existsSync(flows)) continue;
    for (const f of fs.readdirSync(flows).filter((x) => /\.ya?ml$/.test(x)).sort()) {
      let text = '';
      try { text = fs.readFileSync(path.join(flows, f), 'utf8'); } catch { continue; }
      for (const m of text.matchAll(/^\s*-?\s*uses:\s*(block:[a-z][a-z0-9-]*@[0-9]+)\s*$/gm)) {
        if (!out.has(m[1])) out.set(m[1], []);
        if (!out.get(m[1]).includes(name)) out.get(m[1]).push(name);
      }
    }
  }
  return out;
}

export function blockInventory(projectDir) {
  // `projectDir` may be relative (a test passes '.'); path.join then gives a relative
  // path, and every lookup below would silently find nothing
  const root = path.resolve(projectDir);
  let blocks = [];
  try { blocks = scanBlocks(root)?.blocks ?? []; } catch { blocks = []; }
  const usedBy = blocksByExample(root);
  const lines = [];
  const seen = new Set();
  const row = (b) => {
    const ins = Object.entries(b.inputs ?? {}).map(([k, v]) => `${k}${v?.type ? `:${v.type}` : ''}${v?.required === false ? '(可省)' : '(必填)'}`);
    const outs = Object.entries(b.outputs ?? {}).map(([k, v]) => `${k}${v?.type ? `:${v.type}` : ''}`);
    const ex = usedBy.get(b.ref) ?? [];
    return `- \`${b.ref}\`${b.title ? `（${b.title}）` : ''}${b.agent ? ` · agent ${b.agent}` : ''}${ex.length ? ` · 用于示例 ${ex.join('、')}` : ''}`
      + ` · 输入：${ins.length ? ins.join('、') : '（无，可多带一个键）'}`
      + ` · 输出：${outs.length ? outs.join('、') : '（无）'}`;
  };
  for (const b of blocks) { seen.add(b.ref); lines.push(row(b)); }
  // a ref an example uses that this checkout's blocks/ does not hold (an example may
  // carry its own blocks dir) is still named, so the flow maker does not invent one
  for (const [ref, names] of usedBy) if (!seen.has(ref)) lines.push(`- \`${ref}\` · 用于示例 ${names.join('、')}（该示例自带的块）`);
  return lines;
}

// The judge's three shapes, with what the validator accepts (员工一号: "see the examples"
// was not enough — a model needs the literal field names).
export const JUDGE_SHAPES = [
  '- 数列表长度：`type: judge` + `test: { from: <上游>.<输出>, count: { gte: 3 } }`（也接受 gt/lt/lte/eq）',
  '- 长度恰为 N：`test: { from: <上游>.<输出>, len: N }`（`len` 只接受一个整数，没有范围写法；要「至少 N」对列表用 `count: { gte: N }`、对数值用 `number: { gte: N }`）',
  '- 看是否包含某段文字：`test: { from: <上游>.<输出>, includes: "agent" }`',
  '- 相等：`test: { from: <上游>.<输出>, equals: "ok" }`；对阶段序号：`test: { from: stage.iteration, gte: 2 }`',
  '- 判定是「成立 → 通过、不成立 → 失败」（`E_JUDGE_FALSE`）；`from` 只认普通节点的输出或 `stage.iteration`',
];

export function homerContextDoc(rootDir) {
  const parts = [];
  parts.push('# 本版能力与限制（由 README.md 与 docs/*.md 生成；不要手改）');
  // #59: a line the reader will ask for first — how the project starts. It is the
  // README's own sentence, quoted, so it is true of the version it was generated
  // from rather than a second place to keep the truth.
  const start = startLine(read(path.join(rootDir, 'README.md')));
  if (start) {
    parts.push('', '## 启动', `- ${start}`);
    if (/serve/.test(start)) parts.push('- 然后浏览器打开 `http://127.0.0.1:8787/ui`（画布）或 `/records`（运行记录）。');
  }
  const readme = read(path.join(rootDir, 'README.md'));
  if (readme) {
    parts.push('', '## README.md');
    for (const h of headings(readme)) parts.push(`${' '.repeat(h.level - 1)}- ${oneLine(h.title)}${h.first ? `：${oneLine(h.first)}` : ''}`);
  }
  const docs = path.join(rootDir, 'docs');
  if (fs.existsSync(docs)) {
    for (const f of fs.readdirSync(docs).filter((x) => x.endsWith('.md')).sort()) {
      const hs = headings(read(path.join(docs, f)));
      if (!hs.length) continue;
      parts.push('', `## docs/${f}`);
      for (const h of hs) parts.push(`${' '.repeat(h.level - 1)}- ${oneLine(h.title)}${h.first ? `：${oneLine(h.first)}` : ''}`);
    }
  }
  // #58 (AG-2.1, 员工一号 69383fbf): the examples, so "examples/web-digest 是做什么的"
  // is answered from the example itself. Its README's first paragraph says it best
  // (a heading and any quoting folds to one line); failing that, the first comment
  // block of its first flow. The paths are listed either way.
  const exRoot = path.join(rootDir, 'examples');
  if (fs.existsSync(exRoot)) {
    const rows = [];
    for (const name of fs.readdirSync(exRoot).sort()) {
      if (!fs.statSync(path.join(exRoot, name)).isDirectory()) continue;
      const flowsDir = path.join(exRoot, name, 'flows');
      const flows = fs.existsSync(flowsDir) ? fs.readdirSync(flowsDir).filter((f) => /\.ya?ml$/.test(f)).sort() : [];
      const purpose = examplePurpose(read(path.join(exRoot, name, 'README.md')), name) ?? (flows[0] ? flowComment(read(path.join(flowsDir, flows[0])), name) : null);
      if (purpose === null && !flows.length) continue;
      rows.push(`### examples/${name}`, `- 用途：${purpose ?? '（没有说明）'}`, `- 文件：${flows.length ? flows.map((f) => `examples/${name}/flows/${f}`).join('、') : `examples/${name}/README.md`}`);
    }
    if (rows.length) parts.push('', '## 示例（examples/ 下的现成流水线）', ...rows);
  }
  // #64 (员工一号): each example's steps as a contract, read from the example's flow —
  // a multi-step flow stops losing its tail when the steps, their outputs and who binds
  // them are in the material
  const contracts = exampleContracts(rootDir);
  if (contracts.length) parts.push('', '## 示例的每一步（产出与去向；从示例的 flow 读出）');
  for (const ex of contracts) {
    parts.push('', `### examples/${ex.name}（${ex.file}）`);
    for (const st of ex.steps) {
      const outs = st.outputs.join('、') || (st.kind === 'judge' ? '（无；判定成立 → 通过、不成立 → 失败）' : '（无）');
      const req = st.required.length ? `必填输入 ${st.required.join('、')}；` : '';
      const j = st.testFrom ? `判定读 ${st.testFrom}；` : '';
      const used = st.consumedBy.length ? `给 ${st.consumedBy.join('、')}` : '最后一步，没人再读它的产出';
      parts.push(`- ${st.id}（${st.kind}）：${req}${j}产出 ${outs} → ${used}`);
    }
  }
  // #63 (员工一号): the blocks a flow can use, with the keys each one declares, and the
  // judge's literal shapes — both generated from the same sources the validator reads
  const inv = blockInventory(rootDir);
  // #86: the page is generated from blocks/ — a block added since the last generation
  // (the drawing blocks, a new one) is named here even when the checked-in file is
  // older, so this document never names a block list that lacks one the server offers
  const known = new Set(inv.map((l) => /^- `(block:[^`]+)`/.exec(l)?.[1]).filter(Boolean));
  let added = [];
  try { added = (scanBlocks(rootDir)?.blocks ?? []).filter((b) => !known.has(b.ref)); } catch { added = []; }
  const rows = [...inv, ...added.map((b) => {
    const ins = Object.entries(b.inputs ?? {}).map(([k, v]) => `${k}${v?.type ? `:${v.type}` : ''}${v?.required === false ? '(可省)' : '(必填)'}`);
    const outs = Object.entries(b.outputs ?? {}).map(([k, v]) => `${k}${v?.type ? `:${v.type}` : ''}`);
    return `- \`${b.ref}\`${b.title ? `（${b.title}）` : ''}${b.agent ? ` · agent ${b.agent}` : ''} · 输入：${ins.length ? ins.join('、') : '（无，可多带一个键）'} · 输出：${outs.length ? outs.join('、') : '（无）'}`;
  })];
  if (rows.length) parts.push('', `## 块（agent 节点的 uses 只能从这里选；共 ${rows.length} 个）`, ...rows);
  if (JUDGE_SHAPES.length) parts.push('', '## 检查节点（type: judge）的写法', ...JUDGE_SHAPES);
  // #58 (员工一号 db74fac5): the pages a reader is looking at, in their own words —
  // what it is, how to use it, where the result shows. Hand-written on purpose: a
  // heading scrape of the UI code says nothing a person asks about.
  parts.push('', '## 页面（人打开的三个页面）');
  for (const [page, lines] of Object.entries(PAGES)) {
    parts.push('', `### ${page}`, ...lines.map((l) => `- ${l}`));
  }
  return parts.join('\n') + '\n';
}

// Kept current by hand alongside the pages themselves (test/homer.test.js checks the
// anchors: each page's html file and the ids it names).
export const PAGES = {
  '/ui（画布）': [
    '是什么：把一条流水线画成方块和连线的页面。',
    '怎么用：上方「样例」选一条现成的（或「打开 YAML」）；点方块在右侧看/改它的配置；画布下面的运行条在任何标签下都在：左边是流程开始节点声明的每个参数（填按类型、默认值预填），右边「运行」按这次填的值跑一次（页面用的是演示执行器）；「高级」里有导出、校验与运行时用的路径。',
    'agent 节点的「运行设置」里执行器只列这台机器装了的（没装的置灰、写「本机未安装」），旁边「重新检测」可再查一次；下面是「这台机器上的 provider」：地址 + 认证方式 + key，保存后只显示「已配置」，可「更换 / 清除」。key 只存本机 .forge/credentials/<节点 id>.json，跑节点时注入，不写 flows/、不进事件与记录；opencode 暂不支持在这里配 provider（可以存，但跑时不会注入）。',
    '结果在哪看：画布下方的运行条选一次运行，方块会按状态着色；真正的结果去 /records。',
    '块库末尾还有「归档」（type: archive）：它不跑进程，只按 include（如 ["**/*.html"]）把这次运行里其它节点写出的文件登记为产物；记录页能逐条打开与下载，也能一次下载全部登记产物成一个 tar（没有登记产物时那个按钮是灰的）。',
    '管家生成的流程会再按「分工约定」检查一遍：能写死的步骤该用脚本、一个 agent 只做一件事、纯变换的 agent 步骤建议写 cache: reuse、末尾要有归档节点；这些只是建议，不影响校验通过与否，会在 YAML 上方逐条列出。',
  ],
  '/records（运行记录）': [
    '是什么：每一次运行的记录，列表一行一次。',
    '怎么用：点一行看这次运行；上方是节点图，点任一方块在右边打开那一步的详情（状态、耗时、token 与费用、入参、出参、失败原因与修法、原始事件）；失败的步骤还会给出可复制的重跑命令 forge rerun。',
    '结果在哪看：都在这一页；运行中的图会自己刷新。',
  ],
  '/homer（管家，AG-2 上线后）': [
    '是什么：在这个页面里直接问「这个流水线怎么跑、为什么这么设计」，管家按本仓库的材料回答并给出处。',
    '怎么用：在输入框里提问，可带当前打开的 run；答案会列出引用的文件/小节或运行步骤。同一个页签下面有一个「生成流水线」框：一句话 → 管家写 YAML 并当场校验 → 可复制、下载，或「校验并保存」到 flows/（同名文件要先点覆盖）→「保存并运行」跑一次。',
    '结果在哪看：对话就留在页面里，历史保存在项目的 .forge/homer/ 下；生成并保存的流程会出现在画布的「样例」列表里。',
  ],
};

// The pages are described by hand; this keeps a described page from outliving the
// page itself (an id or file it names must exist).
export function pageAnchors() {
  return [
    // `extra`: ids the page's own script renders (not in its html)
    { page: '/ui（画布）', file: 'ui/index.html', ids: ['sample', 'advanced', 'run-fields', 'run-bar', 'btn-run-bar'], extra: [{ file: 'ui/canvas.js', ids: ['run-params'] }] },
    { page: '/records（运行记录）', file: 'ui/records.html', ids: ['graph', 'node-detail', 'steps'] },
    { page: '/homer（管家，AG-2 上线后）', file: null, ids: [] },
  ];
}

export function contextIsCurrent(rootDir) {
  const want = homerContextDoc(rootDir);
  const have = read(path.join(rootDir, HOMER_CONTEXT_DOC));
  return have === want;
}

// `GET /homer/context`: facts about this checkout, read-only.
// `serve.js` imports this module; the few facts it owns (the deployed sha and the run
// list) are handed in by the caller, so the two do not import each other.

export function homerContext(rootDir, deps = {}) {
  const version = deps.deployVersion ? deps.deployVersion(rootDir) : null;
  // `recordList` hands back `{version, runs}`; the list is what the butler shows
  const listed = deps.recordList ? deps.recordList(rootDir, 5) : null;
  const list = Array.isArray(listed) ? listed : (listed?.runs ?? []);
  let blocks = [];
  try { blocks = scanBlocks(rootDir)?.blocks ?? []; } catch { blocks = []; }
  const examples = [];
  const ex = path.join(rootDir, 'examples');
  if (fs.existsSync(ex)) {
    for (const name of fs.readdirSync(ex).sort()) {
      const flows = path.join(ex, name, 'flows');
      const files = fs.existsSync(flows) ? fs.readdirSync(flows).filter((f) => /\.ya?ml$/.test(f)).sort() : [];
      if (files.length || fs.existsSync(path.join(ex, name, 'README.md'))) examples.push({ name, flows: files.map((f) => `examples/${name}/flows/${f}`) });
    }
  }
  const runs = list.map((r) => ({ run_id: r.run_id, run_started_at: r.run_started_at, status: r.status, code: r.code ?? null, steps: (r.cells ?? []).length }));
  const usedBy = blocksByExample(rootDir);
  return {
    version,
    port: null, // the caller fills the port it is served on
    nodeKinds: ['agent (uses: block:<id>@<n>)', 'start', 'script', 'judge', 'call', 'pipeline'],
    examples,
    // #63: the inputs/outputs a flow has to bind (the flow maker reads this)
    blocks: blocks.map((b) => ({
      ref: b.ref,
      title: b.title ?? null,
      agent: b.agent ?? null,
      inputs: Object.fromEntries(Object.entries(b.inputs ?? {}).map(([k, v]) => [k, { type: v?.type ?? null, required: v?.required !== false }])),
      outputs: Object.fromEntries(Object.entries(b.outputs ?? {}).map(([k, v]) => [k, { type: v?.type ?? null }])),
      // #63 (员工一号): which example's flow uses it — block:design@1 and block:build@1
      // are both real, and only this says which one a web-digest step wants
      usedBy: usedBy.get(b.ref) ?? [],
    })),
    runs,
    promptCurrent: contextIsCurrent(rootDir),
  };
}

// The answer should take seconds, not minutes: the prompt asks for a short answer and
// the process runs in its own session so a timeout can end it together with anything
// it started.
export function homerPrompt(rootDir, { version = null, context = null, question = '', template = HOMER_PROMPT } = {}) {
  const tpl = read(path.join(rootDir, template));
  if (tpl === null) return null;
  return tpl
    .replace(/\$VERSION\b/g, version ?? '(unknown)')
    .replace(/\$CONTEXT\b/g, context ?? homerContextDoc(rootDir).trim())
    .replace(/\$QUESTION\b/g, String(question));
}

// The run a question is about, as the butler reads it: its steps and the failed ones.
export function runDigest(rootDir, runId, deps = {}) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(runId)) return null;
  const run = deps.recordRun ? deps.recordRun(rootDir, runId) : null;
  if (!run) return null;
  const ends = run.events.filter((e) => e.type === 'stage.end');
  return {
    run_id: runId,
    cells: run.cells.map((c) => ({ key: c.key, stage: c.stage, iteration: c.iteration, status: c.status, lastSeq: c.lastSeq })),
    failed: ends.filter((e) => e.payload?.status && e.payload.status !== 'ok').map((e) => ({ stage: e.stage, iteration: e.iteration, status: e.payload.status, code: e.payload.code ?? null })),
    end: run.events.find((e) => e.type === 'run.end')?.payload ?? null,
  };
}

// What the model may be held to: the files the prompt carried and the documents the
// answer names. Only things that exist here become a source.
export function sourcesOf(rootDir, { docs = null, answer = '', runId = null } = {}) {
  const out = [];
  const docFiles = docs ?? ['README.md', ...(fs.existsSync(path.join(rootDir, 'docs')) ? fs.readdirSync(path.join(rootDir, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`) : [])];
  for (const f of docFiles) {
    if (!fs.existsSync(path.join(rootDir, f))) continue;
    if (answer.includes(f)) {
      // the heading it cites, when one is named
      // the heading the answer names — by its whole title or by the part before a
      // colon (`判据` for 「判据：按顺序问自己四个问题」)
      // the first heading the answer names — the most specific one (its first line
    // carries the claim), not whichever heading the answer happens to mention first
    // in passing (`见 docs/node-selection.md` names the file, not its 「判据」)
    const named = headings(read(path.join(rootDir, f))).filter((x) => answer.includes(x.title) || (x.title.includes('：') && answer.includes(x.title.split('：')[0])));
    named.sort((a, b) => b.level - a.level);
    const h = named[0];
      out.push({ file: f, ...(h ? { heading: h.title } : {}) });
    }
  }
  if (answer.includes('prompts/homer-context.md') && fs.existsSync(path.join(rootDir, HOMER_CONTEXT_DOC))) out.push({ file: HOMER_CONTEXT_DOC });
  if (runId && answer.includes(runId)) out.push({ run: runId });
  return out;
}

function unavailable(action, detail, errorPath = 'POST /homer/ask') {
  return structuredError({ code: 'E_HOMER_UNAVAILABLE', severity: 'block', locatable: false, path: errorPath, ids: [], fix: { action, detail: String(detail ?? '').slice(-600) } });
}

// One question, one answer. Synchronous: the caller waits up to `timeoutMs`; past it
// the answer is a failure with the reason, never a made-up reply and never a
// background job.
// #62 (员工一号 review): the timeout sentence reads its number from the constant, so a
// later change to the limit cannot leave the words saying ten minutes.
const limitWords = (ms) => (ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`);
export const timeoutSentence = (ms) => `等了 ${limitWords(ms)}没有回答；这句话太长，可以拆小一点`;

const unavailableFor = (errorPath) => (action, detail) => unavailable(action, detail, errorPath);

export function askHomer({ rootDir, question, run = null, timeoutMs = TIMEOUT_MS, spawn = nodeSpawn, bin = process.env.HOMER_BIN || 'claude', model = process.env.HOMER_MODEL || 'free-model', deps = {}, template = HOMER_PROMPT, errorPath = 'POST /homer/ask', prompt: promptText = null } = {}) {
  return new Promise((resolve) => {
    if (typeof question !== 'string' || !question.trim()) {
      resolve({ errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: errorPath, ids: [], fix: { action: 'body is {"question": "<text>", "run": "<run id, optional>"}' } })] });
      return;
    }
    const digest = run ? runDigest(rootDir, run, deps) : null;
    if (run && !digest) {
      resolve({ errors: [structuredError({ code: 'E_INVALID_ARGS', severity: 'block', locatable: false, path: `${errorPath} run`, ids: [], fix: { action: 'the run id does not name a run in this project', run } })] });
      return;
    }
    const version = deps.deployVersion ? deps.deployVersion(rootDir) : null;
    const contextText = homerContextDoc(rootDir).trim();
    const questionText = digest ? `${question}\n\n[reader is looking at run ${digest.run_id}] ${JSON.stringify({ cells: digest.cells, failed: digest.failed, end: digest.end })}` : question;
    const prompt = promptText ?? homerPrompt(rootDir, { version, context: contextText, question: questionText, template });
    if (prompt === null) {
      resolve({ errors: [unavailableFor(errorPath)('the butler prompt is missing; check out prompts/homer.md', `${template} not found`)] });
      return;
    }
    const argv = ['-p', '--output-format', 'json', '--model', String(model)];
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(bin, argv, { cwd: homerCwd(rootDir), env: homerEnv(process.env), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      resolve({ errors: [unavailableFor(errorPath)('retry when the machine is ready', `the butler runtime could not start: ${e?.code ?? e?.message}`)] });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      // the whole session (detached): the runtime and anything it started
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* not a leader, or already gone */ }
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      done({ errors: [unavailableFor(errorPath)(timeoutSentence(timeoutMs), `no answer within ${Math.round(timeoutMs / 1000)} s`)] });
    }, timeoutMs);
    child.on('error', (e) => done({ errors: [unavailableFor(errorPath)('install the runtime or set HOMER_BIN', `${bin} could not start: ${e.code ?? e.message}`)] }));
    child.stdout?.on('data', (c) => (stdout += c));
    child.stderr?.on('data', (c) => (stderr += c));
    child.on('close', (code) => {
      const duration = Date.now() - startedAt;
      if (code !== 0) {
        done({ errors: [unavailableFor(errorPath)('retry when the runtime is available', `exit ${code}: ${stderr.trim().slice(-400) || 'no stderr'}`)] });
        return;
      }
      let doc = null;
      try { doc = JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1)); } catch { doc = null; }
      const answer = typeof doc?.result === 'string' ? doc.result.trim() : '';
      if (!answer) {
        done({ errors: [unavailableFor(errorPath)('retry; the runtime printed no answer', stderr.trim().slice(-400) || stdout.trim().slice(-400))] });
        return;
      }
      const usage = usageOf([JSON.stringify(doc)], 'claude-code');
      done({
        answer,
        sources: sourcesOf(rootDir, { answer, runId: digest?.run_id ?? null }),
        runtime: { name: 'homer', program: bin, model, duration_ms: duration, ...(usage ? { usage } : {}) },
        run: digest?.run_id ?? null,
        promptCurrent: contextIsCurrent(rootDir),
      });
    });
    child.stdin?.on('error', () => { /* the runtime may close stdin first */ });
    child.stdin?.end(prompt);
  });
}

// The butler's working directory: a scratch dir, never the project — nothing it does
// can land in the checkout.
export function homerCwd(rootDir) {
  const dir = path.join(rootDir, '.forge', 'homer', 'cwd');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function homerEnv(env) {
  const out = { ...env };
  for (const k of ['FORGE_EVENTS', 'FORGE_CHECKS_FILE', 'FORGE_PREV_SEQ', 'FORGE_NODE_DIR', 'FORGE_NODE_LEADER', 'FORGE_TASK_BOOK', 'FORGE_INJECTED_VALUES']) delete out[k];
  return out;
}

// ---- the conversation --------------------------------------------------------
function sessionFile(rootDir, session) {
  const dir = path.join(rootDir, '.forge', 'homer');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${sessionFileSafe(session)}.jsonl`);
}
export function sessionFileSafe(session) {
  const s = String(session ?? DEFAULT_SESSION).trim() || DEFAULT_SESSION;
  if (!/^[A-Za-z0-9._-]{1,60}$/.test(s)) throw new Error('session must be 1-60 of [A-Za-z0-9._-]');
  return s;
}

export function appendChat(rootDir, session, entry) {
  const f = sessionFile(rootDir, session);
  fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
  return f;
}

export function readChat(rootDir, session, limit = 50) {
  const f = sessionFile(rootDir, session);
  if (!fs.existsSync(f)) return [];
  const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
  return lines.slice(-limit).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

export function listChat(rootDir) {
  const dir = path.join(rootDir, '.forge', 'homer');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => {
    const p = path.join(dir, f);
    const st = fs.statSync(p);
    const last = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).at(-1);
    let at = null;
    let q = null;
    try { const d = JSON.parse(last); at = d?.at ?? null; q = d?.question ?? null; } catch { /* a partial last line */ }
    return { session: f.slice(0, -6), at, question: q, lines: fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length, mtime: st.mtimeMs };
  }).sort((a, b) => b.mtime - a.mtime);
}

// what `serve.js` calls by default: the context with the server's own facts
export function buildHomerContext(rootDir, deps = {}) {
  return homerContext(rootDir, deps);
}

// ---- AG-3: a flow, from a conversation (#58) ------------------------------------
//
// One reply of the model becomes a flow the reader can look at, run as a dry run, and
// download: the YAML is taken out of its answer, parsed, and put through the same
// validator `forge validate` uses. Nothing is written and nothing is run here — the
// person owns the file, and a flow that does not validate is reported with the same
// structured errors, never repaired by guessing.
const MAX_PROPOSAL = 100_000;

// The YAML the model printed: a fenced block that carries nodes (```yaml, ```yml or
// bare ```), else the part of the reply that reads as a flow. `null` when there is none.
export function extractFlowYaml(answer) {
  const text = String(answer ?? '').replace(/\r\n/g, '\n');
  const blocks = [];
  const fence = /^[ \t]*```[ \t]*([A-Za-z]*)[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;
  for (let m; (m = fence.exec(text)); ) blocks.push({ lang: m[1].toLowerCase(), body: m[2] });
  const flowish = (b) => b.body.includes('\nnodes:') || b.body.startsWith('nodes:');
  const pick = blocks.find((b) => (b.lang === 'yaml' || b.lang === 'yml') && flowish(b)) ?? blocks.find(flowish);
  if (pick) {
    const body = pick.body.trim();
    return body.length > 0 ? body : null;
  }
  const at = text.search(/^(?:---[ \t]*\n)?[ \t]*nodes[ \t]*:/m);
  return at >= 0 ? text.slice(at).replace(/^---[ \t]*\n/, '').trim() : null;
}

export function pipelinePrompt(rootDir, { version = null, context = null, question = '' } = {}) {
  const tpl = read(path.join(rootDir, HOMER_PIPELINE_PROMPT));
  if (tpl === null) return null;
  return tpl
    .replace(/\$VERSION\b/g, version ?? '(unknown)')
    .replace(/\$CONTEXT\b/g, context ?? homerContextDoc(rootDir).trim())
    .replace(/\$QUESTION\b/g, String(question));
}

// `projectDir` is where the blocks and agents are resolved from; the flow itself is
// never written anywhere.
// A chat question that turns out to be "build me a flow": the chat's own words, then the
// flow-maker instruction, so the answer is the same YAML the generation box would give.
// The model's own answer (its prose) is kept as `answer`.
export function flowQuestionPrompt(rootDir, { question }) {
  const ask = read(path.join(rootDir, HOMER_PROMPT));
  if (ask === null) return null;
  const maker = read(path.join(rootDir, HOMER_PIPELINE_PROMPT)) ?? '';
  return `${ask
    .replace(/\$VERSION\b/g, '(asked from the chat)')
    .replace(/\$CONTEXT\b/g, '')
    .replace(/\$QUESTION\b/g, String(question))}

The person above is asking for a FLOW. Answer it by writing the flow, following exactly the
rules that follow (they override the "you cannot write a flow" line above: here you draft
one YAML, which the page shows and the reader decides to save):

${maker.split('$VERSION')[0].replace(/\$QUESTION\b/g, '').replace(/\$CONTEXT\b/g, '').trim()}

What the person asks for (build the flow from this):
${String(question)}`;
}

// #75 (shangxinha's step 2): a SHAPE check for a generated flow, beside (not instead of)
// the validator. A flow that validates can still be the wrong shape for a person to
// maintain: several jobs stuffed into one agent, a step that is deterministic but was
// given to a model, a cacheable agent step without `cache: reuse`, no archive node at the
// end. Every problem is one sentence naming the node and what to do.
//
//   determinism: a script step is deterministic by construction; an agent node must
//                have a job that needs understanding/judgement/creation. A node's
//                `with.request` / `run` text that only fills a template, parses values,
//                resizes, or runs a fixed command is deterministic → it should be script.
//   one job:     an agent node's request/title that lists several of (write prompt |
//                draw image | evaluate/score | parse | copy) with "and / 、 / +" is
//                more than one responsibility.
//   cache:       an agent node that is NOT the creative step of this flow (no file
//                output of its own, its whole job is a template/translation/prompt
//                writing) should carry `cache: reuse`; a `with:` value with a
//                timestamp / random / uuid breaks every hit.
//   archive:     the flow must end in `type: archive` so the run's files are registered.
const SHAPE_JOBS = [
  ['写提示词', /写提示词/i],
  ['画图', /画图|生成图|绘制|出图|画一张|画一[张幅个]/i],
  ['评价', /评价|评分|打分|评估|evaluat|score/i],
  ['解析', /解析|提取|parse|extract/i],
  ['复制', /复制到|拷贝到|copy to/i],
];
const DETERMINISTIC_HINTS = /模板|拼装|拼接|替换占位符|格式化成|改成 \d+ ?(px|x)|resize|缩放|缩放到|复制到|拷贝到|解析 JSON|读入|读取文件|执行命令|运行 node|run:\s*node/i;
const RANDOM_IN_WITH = /\$\{\{|Date\.now|Math\.random|randomUUID|timestamp|时间戳|uuid/i;

export function checkFlowShape(flow) {
  const out = [];
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const warn = (code, node, action, field = null, extra = {}) => out.push({ code, node: node ?? null, ...(field ? { field } : {}), action, ...extra });
  const isAgent = (n) => n && n.type === undefined && typeof n.uses === 'string' && !n.run;
  const text = (n) => [n?.with?.request, n?.name, n?.title].filter((x) => typeof x === 'string').join(' ').trim();
  for (const n of nodes) {
    if (n?.type === 'archive') continue;
    if (isAgent(n)) {
      const t = text(n);
      // one responsibility
      const jobs = SHAPE_JOBS.filter(([, rx]) => rx.test(t)).map(([name]) => name);
      if (jobs.length > 1) warn('E_SHAPE_MULTI_JOB', n.id, `agent 节点「${n.id}」同时承担 ${jobs.join(' + ')}：每个 agent 只负一个职责，拆成几个节点（确定性部分改脚本）`, 'with.request', { jobs });
      // determinism
      if (DETERMINISTIC_HINTS.test(t)) warn('E_SHAPE_NOT_DETERMINISTIC', n.id, `agent 节点「${n.id}」做的是能写死的步骤（模板/解析/尺寸/固定命令）：确定性步骤一律 type: script，只有需要理解/判断/创作的一步才给 agent`, 'with.request');
      // cache (员工一号: a SUGGESTION, only for pure transforms — writing a prompt,
      // translating, formatting, summarising material: same input, same output by
      // nature. A creative or evaluating step may want a new result for the same input,
      // so it is never required; but when it names `cache: reuse`, its key must be whole)
      const reuse = n.cache?.reuse === true || n.cache === 'reuse';
      // (员工一号: narrow — a pure transform's REQUEST says so; the block type alone is
      // not a reason, a design block may be asked to draw)
      const pureTransform = /写提示词|提示词模板|翻译成|格式化|排版|整理成|总结|摘要|summar/i.test(t);
      if (!reuse && pureTransform) {
        warn('E_SHAPE_NO_CACHE', n.id, `agent 节点「${n.id}」是纯变换（把输入变成文本/提示词/摘要）：同输入必然同输出，建议写 cache: reuse——缓存键是 with 绑定的输入 + 参数 + 提示词内容 + 执行器/模型。这不是错误，是分工约定`, 'cache');
      }
      if (n.with && typeof n.with === 'object' && Object.values(n.with).some((v) => typeof v === 'string' && RANDOM_IN_WITH.test(v))) {
        warn('E_SHAPE_CACHE_BROKEN', n.id, `agent 节点「${n.id}」的 with 里有随机值/时间戳：缓存键含 with 绑定的输入，它们每次不同就永远不命中`, 'with');
      }
    }
    if (n?.type === 'script' && typeof n.run === 'string' && /\bopen http|\bcurl\b|\bwget\b/.test(n.run)) {
      // a fixed command is fine; this rule only flags nothing — kept as a placeholder
      // for future shape rules that need a script's internals
    }
  }
  const hasArchive = nodes.some((n) => n?.type === 'archive');
  if (!hasArchive) warn('E_SHAPE_NO_ARCHIVE', null, '流程末尾缺少归档节点：加一个 type: archive（include 写明要收的文件，如 ["**/*.html"]），这次运行写出的文件才会登记成产物、能在记录页打开与下载');
  return out;
}

export function proposeFlow({ rootDir, question, timeoutMs = TIMEOUT_MS, spawn = nodeSpawn, bin = process.env.HOMER_BIN || 'claude', model = process.env.HOMER_MODEL || 'free-model', deps = {}, prompt = pipelinePrompt, ask = askHomer, kind = 'pipeline', run = null } = {}) {
  const chat = kind === 'question';
  const askPipeline = (args) => (chat
    ? ask({ ...args, prompt: flowQuestionPrompt(rootDir, { question: args.question }) ?? undefined })
    : ask({ ...args, template: HOMER_PIPELINE_PROMPT, errorPath: 'POST /homer/pipeline' }));
  const fail = (detail) => {
    const r = unavailable('retry, or say more about what the flow should do', detail, 'POST /homer/pipeline');
    return { kind: chat ? 'flow' : 'pipeline', errors: [r] };
  };
  return Promise.resolve()
    .then(() => askPipeline({ rootDir, question, timeoutMs, spawn, bin, model, deps, ...(run ? { run } : {}) }))
    .then((out) => {
      if (out?.errors) return out;
      const yaml = extractFlowYaml(out.answer ?? '');
      if (!yaml) return fail('the reply carried no YAML flow (a ```yaml block with `nodes:`)');
      if (yaml.length > MAX_PROPOSAL) return fail(`the flow is ${yaml.length} bytes; the limit is ${MAX_PROPOSAL}`);
      let flow;
      try {
        flow = parseYaml(yaml, '<flow from the butler>');
      } catch (e) {
        return {
          kind: chat ? 'flow' : 'pipeline',
          yaml,
          errors: [structuredError({ code: 'E_SCHEMA_INVALID', severity: 'block', locatable: true, path: '<flow from the butler>', ids: [], fix: { action: 'fix-syntax', detail: String(e?.message ?? e).slice(0, 300) } })],
          answer: out.answer,
          sources: out.sources ?? [],
          runtime: out.runtime ?? null,
        };
      }
      const errors = validateFlow(flow, { file: '<flow from the butler>', p0: true, projectDir: rootDir, strictStart: false });
      // #75: the shape check rides WITH the validator's result — the shape problems are
      // listed one by one beside the errors, as suggestions (员工一号: they do not block
      // the YAML, saving or running; the validator alone decides `flow`).
      const shape = checkFlowShape(flow);
      return {
        kind: chat ? 'flow' : 'pipeline',
        yaml,
        flow: errors.length ? null : flow,
        errors,
        ...(shape.length ? { shape } : {}),
        answer: out.answer,
        sources: out.sources ?? [],
        runtime: out.runtime ?? null,
      };
    });
}
