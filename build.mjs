import * as esbuild from 'esbuild'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const isDev = process.argv.includes('--dev')

// Everything is bundled from lockfile-pinned npm dependencies. (Previously
// marked/dompurify/Trystero were externalized and resolved at runtime from
// esm.sh via an import map — a third-party CDN inside the security
// boundary of an app holding identity keys, requiring 'unsafe-eval' and
// pinned-by-nothing-but-URL code.)
const result = await esbuild.build({
  entryPoints: ['src/app.js'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  write: false,
  minifyWhitespace: !isDev,
  minifySyntax: !isDev,
  minifyIdentifiers: false,
  sourcemap: isDev ? 'inline' : false,
})

if (!result.outputFiles?.[0]) throw new Error('esbuild produced no output')
const js = new TextDecoder().decode(result.outputFiles[0].contents)
const template = readFileSync('template.html', 'utf8')
const PLACEHOLDER = '__FCHAT_BUNDLE__'
if (template.split(PLACEHOLDER).length !== 2) {
  throw new Error(`template.html must contain exactly one ${PLACEHOLDER} placeholder`)
}
const HASH_TOKEN = '__FCHAT_SCRIPT_HASH__'
if (template.split(HASH_TOKEN).length !== 2) {
  throw new Error(`template.html must contain exactly one ${HASH_TOKEN} token (CSP script hash)`)
}
const escapedJs = js.replace(/<\/script/gi, '<\\/script')
let html = template.replace(PLACEHOLDER, () => escapedJs)
// Hash-based CSP for the inline module: no 'unsafe-inline' needed. The
// browser hashes the script block's exact text (including the newlines
// around the bundle), so extract it from the assembled HTML and hash that.
const scriptMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/)
if (!scriptMatch) throw new Error('inline module script not found in assembled HTML')
const scriptHash = createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64')
html = html.replace(HASH_TOKEN, scriptHash)

mkdirSync('dist', { recursive: true })
writeFileSync('dist/index.html', html)
console.log(`Built dist/index.html (${(html.length / 1024).toFixed(1)}KB)`)

if (!isDev) {
  // Remove any stale binary first so a failed/missing-Go build can never
  // leave yesterday's relay masquerading as this build's output.
  rmSync(resolve('dist/fchat-relay'), { force: true })
  try {
    execFileSync('go', ['build', '-o', resolve('dist/fchat-relay'), '.'], { cwd: 'relay', stdio: 'inherit' })
    console.log('Built dist/fchat-relay')
  } catch (e) {
    if (e.code === 'ENOENT') {
      console.warn('Skipping relay build (Go not available)')
    } else {
      console.error('Relay build FAILED (not a missing-Go problem):', e.message)
      process.exit(1)
    }
  }
}
