#!/usr/bin/env node
// Collects structural facts about Vue components: sizes, template costs, and duplication.
// Read-only. It reports candidates; deciding which ones matter is left to the reader.
//
// Usage: node analyze.mjs [--client <dir>] [--json] [name ...]
//   name: limit per-component output to files whose path contains one of these strings.
//         Duplication is always searched across every component.
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, relative, resolve, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const names = []
let asJson = false
// scripts -> vue-component-analyzer -> skills -> .claude -> project root
let clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../client')
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--json') asJson = true
  else if (args[i] === '--client') clientDir = resolve(args[++i] ?? '')
  else names.push(args[i])
}

const srcDir = join(clientDir, 'src')
if (!existsSync(srcDir)) fail(`No src directory in ${clientDir}. Pass --client <dir>.`)

// Use the project's own compiler so parsing matches the Vue version it ships
let sfc
let postcss = null
try {
  const requireFromClient = createRequire(join(clientDir, 'package.json'))
  const sfcPath = requireFromClient.resolve('@vue/compiler-sfc')
  sfc = requireFromClient(sfcPath)
  postcss = createRequire(sfcPath)('postcss')
} catch (err) {
  if (!sfc) fail(`Could not load @vue/compiler-sfc (${err.code}). Run npm install in ${clientDir}.`)
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

const listFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)]
  )

const isNode = (v) => v && typeof v === 'object' && typeof v.type === 'string'

function walkScript(node, visit) {
  visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.filter(isNode).forEach((n) => walkScript(n, visit))
    else if (isNode(value)) walkScript(value, visit)
  }
}

const FUNCTION_TYPES = ['ArrowFunctionExpression', 'FunctionExpression']
// Work that grows with the data, so repeating it on every render can be noticeable
const HEAVY = /\.(filter|reduce|sort|map|find|findIndex|flatMap|some|every)\s*\(/
const ELEMENT = 1
const INTERPOLATION = 5
const BUILT_IN = ['RouterLink', 'RouterView', 'Transition', 'TransitionGroup', 'KeepAlive', 'Teleport', 'Suspense']
const DIRECTIVE = 7

function analyzeScript(block, info, functions) {
  const ast = sfc.babelParse(block.content, {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
    errorRecovery: true
  }).program
  const lineOf = (n) => n.loc.start.line + block.loc.start.line - 1
  const addFunction = (name, node) =>
    functions.push({
      name,
      file: info.file,
      line: lineOf(node),
      source: block.content.slice(node.start, node.end)
    })

  walkScript(ast, (n) => {
    if (n.type === 'ImportDeclaration') {
      info.imports.push(n.source.value)
    } else if (n.type === 'ImportExpression' || (n.type === 'CallExpression' && n.callee.type === 'Import')) {
      const source = n.source ?? n.arguments[0]
      if (source?.type === 'StringLiteral') info.imports.push(source.value)
    } else if (n.type === 'FunctionDeclaration' && n.id) {
      addFunction(n.id.name, n)
    } else if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && FUNCTION_TYPES.includes(n.init?.type)) {
      addFunction(n.id.name, n)
    } else if (n.type === 'ObjectMethod' && n.key.type === 'Identifier' && !['setup', 'data'].includes(n.key.name)) {
      addFunction(n.key.name, n)
    } else if (n.type === 'ObjectProperty' && ['data', 'methods'].includes(n.key?.name)) {
      info.api = 'options'
    } else if (n.type === 'CallExpression') {
      const callee = n.callee
      if (callee.type === 'Identifier' && ['ref', 'computed', 'watch', 'watchEffect'].includes(callee.name)) {
        info.reactive[callee.name] = (info.reactive[callee.name] ?? 0) + 1
      }
      if (callee.name === 'watch' && /deep:\s*true/.test(block.content.slice(n.start, n.end))) {
        info.findings.push({ kind: 'deep-watch', line: lineOf(n), detail: 'watch with deep: true traverses the whole value' })
      }
      // x.value.sort() reorders the source array in place, which is a side effect in a computed
      if (
        callee.type === 'MemberExpression' &&
        ['sort', 'reverse'].includes(callee.property.name) &&
        callee.object.type === 'MemberExpression' &&
        callee.object.property.name === 'value'
      ) {
        info.findings.push({ kind: 'mutating-sort', line: lineOf(n), detail: `.value.${callee.property.name}() changes reactive state in place` })
      }
    }
  })
  // Options API data() is an ObjectMethod, which the property check above doesn't see
  if (/^\s{2}data\s*\(\s*\)/m.test(block.content)) info.api = 'options'
}

function analyzeTemplate(root, info, heavyNames) {
  const calls = new Map()

  const recordCalls = (text, line, inLoop) => {
    // A template literal or string can hold text that looks like a call; skip plain strings
    const code = text.replace(/'[^']*'|"[^"]*"/g, (s) => s[0] + s[0])
    for (const [, name] of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (!heavyNames.has(name)) continue
      const entry = calls.get(name) ?? { lines: [], inLoop: false }
      entry.lines.push(line)
      entry.inLoop ||= inLoop
      calls.set(name, entry)
    }
    if (HEAVY.test(code)) {
      info.findings.push({ kind: 'inline-work', line, detail: `array work in the template: ${text.trim().replace(/\s+/g, ' ').slice(0, 80)}` })
    }
  }

  const visit = (node, inLoop, depth) => {
    info.maxDepth = Math.max(info.maxDepth, depth)
    if (node.type === INTERPOLATION) {
      recordCalls(node.content.loc.source, node.loc.start.line, inLoop)
      return
    }
    if (node.type !== ELEMENT) return
    info.elements++
    // Vue renders a component it can't resolve as an empty unknown element, with only a console warning
    if (/^[A-Z]/.test(node.tag) && !BUILT_IN.includes(node.tag) && !info.imports.some((i) => basename(i, '.vue') === node.tag)) {
      info.findings.push({ kind: 'not-imported', line: node.loc.start.line, detail: `<${node.tag}> is used but never imported` })
    }

    const directives = node.props.filter((p) => p.type === DIRECTIVE)
    const loop = directives.find((d) => d.name === 'for')
    if (loop) {
      const line = loop.loc.start.line
      const key = directives.find((d) => d.name === 'bind' && d.arg?.content === 'key')
      const loopVars = loop.exp.loc.source.split(/\s(?:in|of)\s/)[0].replace(/[()\s]/g, '').split(',')
      const overRange = /\s(?:in|of)\s+\d+$/.test(loop.exp.loc.source)
      if (!key && node.tag !== 'template') {
        info.findings.push({ kind: 'missing-key', line, detail: 'v-for without :key' })
      } else if (key && !overRange && loopVars.slice(1).includes(key.exp?.loc.source.trim())) {
        info.findings.push({ kind: 'index-key', line, detail: `v-for keyed by index (${key.exp.loc.source.trim()})` })
      }
      if (directives.some((d) => d.name === 'if')) {
        info.findings.push({ kind: 'v-if-with-v-for', line, detail: 'v-if and v-for on one element; filter in a computed' })
      }
      // The list expression is evaluated once per render, not once per row
      recordCalls(loop.exp.loc.source, line, inLoop)
    }
    const looped = inLoop || Boolean(loop)
    for (const d of directives) {
      // Event handlers run on interaction rather than on render
      if (d.name === 'on' || d.name === 'for' || !d.exp) continue
      recordCalls(d.exp.loc.source, d.loc.start.line, looped)
    }
    node.children.forEach((child) => visit(child, looped, depth + 1))
  }

  root.children.forEach((child) => visit(child, false, 1))
  for (const [name, { lines, inLoop }] of calls) {
    info.findings.push({
      kind: 'render-call',
      line: lines[0],
      detail: `${name}() loops over data on every render, from ${lines.length} place(s)${inLoop ? ', at least one inside v-for' : ''}`
    })
  }
}

const components = []
const functions = []
const cssRules = new Map()
const outline = new Map()

const files = listFiles(srcDir)
for (const path of files.filter((f) => f.endsWith('.vue'))) {
  const source = readFileSync(path, 'utf8')
  const { descriptor, errors } = sfc.parse(source, { filename: path })
  const file = relative(srcDir, path)
  const lines = (b) => (b ? b.content.trim().split('\n').length : 0)
  const script = descriptor.scriptSetup ?? descriptor.script
  const info = {
    file,
    lines: source.split('\n').length,
    template: lines(descriptor.template),
    script: lines(script),
    style: descriptor.styles.reduce((sum, s) => sum + lines(s), 0),
    api: descriptor.scriptSetup ? 'script setup' : 'composition',
    elements: 0,
    maxDepth: 0,
    reactive: {},
    imports: [],
    findings: errors.map((e) => ({ kind: 'parse-error', line: e.loc?.start.line ?? 0, detail: e.message }))
  }

  if (script) analyzeScript(script, info, functions)
  if (info.imports.includes('axios')) {
    info.findings.push({ kind: 'direct-axios', line: 0, detail: 'calls axios directly instead of api.js' })
  }

  if (descriptor.template?.ast) {
    const heavy = functions.filter((f) => f.file === file && HEAVY.test(f.source)).map((f) => f.name)
    analyzeTemplate(descriptor.template.ast, info, new Set(heavy))
    const tags = []
    const collect = (n) => {
      if (n.type !== ELEMENT) return
      const cls = n.props.find((p) => p.name === 'class' && p.value)?.value.content ?? ''
      tags.push(`${n.tag}.${cls}`)
      n.children.forEach(collect)
    }
    descriptor.template.ast.children.forEach(collect)
    outline.set(file, tags)
  }

  for (const style of postcss ? descriptor.styles : []) {
    if (style.lang && style.lang !== 'css') continue
    postcss.parse(style.content).walkRules((rule) => {
      // Keyframe steps (from, to, 50%) and media-query rules aren't comparable on their own
      if (rule.parent.type !== 'root') return
      const decls = rule.nodes.filter((n) => n.type === 'decl').map((d) => `${d.prop}:${d.value}`).sort()
      if (!decls.length) return
      const key = `${rule.selector.replace(/\s+/g, ' ')}{${decls.join(';')}}`
      const entry = cssRules.get(key) ?? { selector: rule.selector, size: decls.length + 2, files: new Set() }
      entry.files.add(file)
      cssRules.set(key, entry)
    })
  }
  components.push(info)
}

const pairs = (list) => list.flatMap((a, i) => list.slice(i + 1).map((b) => [a, b]))

// Dice similarity over adjacent token pairs: tolerant of small edits, sensitive to order
function similarity(a, b) {
  const counts = new Map()
  const grams = (tokens) => tokens.slice(1).map((t, i) => `${tokens[i]} ${t}`)
  const [ga, gb] = [grams(a), grams(b)]
  ga.forEach((g) => counts.set(g, (counts.get(g) ?? 0) + 1))
  let shared = 0
  for (const g of gb) {
    const left = counts.get(g) ?? 0
    if (left > 0) {
      shared++
      counts.set(g, left - 1)
    }
  }
  return ga.length + gb.length ? (2 * shared) / (ga.length + gb.length) : 0
}

const tokenize = (code) =>
  code.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '').match(/[\w$]+|[^\s\w]/g) ?? []

for (const f of functions) f.tokens = tokenize(f.source)
const duplicateFunctions = pairs(functions.filter((f) => f.tokens.length >= 20))
  .filter(([a, b]) => a.file !== b.file)
  .map(([a, b]) => ({ a, b, score: similarity(a.tokens, b.tokens) }))
  .filter((p) => p.score >= 0.75)
  .sort((x, y) => y.score - x.score)
  .map(({ a, b, score }) => ({
    similarity: Math.round(score * 100),
    a: `${a.file}:${a.line} ${a.name}`,
    b: `${b.file}:${b.line} ${b.name}`
  }))

const similarTemplates = pairs([...outline].filter(([, tags]) => tags.length >= 10))
  .map(([[a, ta], [b, tb]]) => ({ a, b, similarity: Math.round(similarity(ta, tb) * 100) }))
  .filter((p) => p.similarity >= 40)
  .sort((x, y) => y.similarity - x.similarity)

const sharedCss = [...cssRules.values()].filter((r) => r.files.size > 1)
// Group by the exact set of files, since each set suggests one shared component or stylesheet
const cssGroups = new Map()
for (const r of sharedCss) {
  const key = [...r.files].sort().join(', ')
  const group = cssGroups.get(key) ?? { files: [...r.files].sort(), selectors: [], removableLines: 0 }
  group.selectors.push(r.selector.replace(/\s+/g, ' '))
  group.removableLines += r.size * (r.files.size - 1)
  cssGroups.set(key, group)
}
const duplicateCss = [...cssGroups.values()].sort((a, b) => b.removableLines - a.removableLines)

// Find components nothing imports, and whether routes are loaded lazily
const jsSource = files.filter((f) => f.endsWith('.js') || f.endsWith('.ts')).map((f) => readFileSync(f, 'utf8'))
const allImports = [
  ...components.flatMap((c) => c.imports),
  ...jsSource.flatMap((s) => [...s.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))
]
const unused = components
  .map((c) => c.file)
  .filter((file) => !allImports.some((i) => basename(i, '.vue') === basename(file, '.vue')))
const eagerRoutes = jsSource
  .filter((s) => s.includes('createRouter'))
  .flatMap((s) => [...s.matchAll(/^import\s+(\w+)\s+from\s+['"][^'"]*views\/[^'"]+['"]/gm)].map((m) => m[1]))

const selected = components
  .filter((c) => !names.length || names.some((n) => c.file.toLowerCase().includes(n.toLowerCase())))
  .sort((a, b) => b.lines - a.lines)
if (!selected.length) fail(`No component matches: ${names.join(', ')}`)

const report = { components: selected, duplicateFunctions, similarTemplates, duplicateCss, unused, eagerRoutes }
if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const section = (title, rows) => console.log(`\n## ${title}\n${rows.length ? rows.join('\n') : 'none'}`)
  section('Components (lines: template/script/style)', selected.map((c) =>
    `${c.file}: ${c.lines} (${c.template}/${c.script}/${c.style}), ${c.api}, ${c.elements} elements, depth ${c.maxDepth}, ` +
    (Object.entries(c.reactive).map(([k, v]) => `${v} ${k}`).join(', ') || 'no reactive calls')))
  section('Findings', selected.flatMap((c) =>
    c.findings.map((f) => `${c.file}${f.line ? `:${f.line}` : ''} [${f.kind}] ${f.detail}`)))
  section('Similar functions in different files', duplicateFunctions.map((d) => `${d.similarity}% ${d.a} <-> ${d.b}`))
  section('Similar template structure', similarTemplates.map((d) => `${d.similarity}% ${d.a} <-> ${d.b}`))
  section('Identical CSS rules', duplicateCss.map((g) =>
    `~${g.removableLines} removable lines, ${g.selectors.length} rules in ${g.files.join(', ')}: ` +
    g.selectors.slice(0, 6).join(' | ') + (g.selectors.length > 6 ? ' | ...' : '')))
  section('Components nothing imports', unused)
  section('Routes loaded up front', eagerRoutes.length ? [eagerRoutes.join(', ')] : [])
}
