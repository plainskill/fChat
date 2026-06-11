import * as esbuild from 'esbuild'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const isDev = process.argv.includes('--dev')

const result = await esbuild.build({
  entryPoints: ['src/app.js'],
  bundle: true,
  format: 'esm',
  target: 'es2020',
  external: ['trystero/torrent', 'marked', 'dompurify', '@trystero-p2p/nostr', '@trystero-p2p/torrent'],
  write: false,
  minifyWhitespace: !isDev,
  minifySyntax: !isDev,
  minifyIdentifiers: false,
  sourcemap: isDev ? 'inline' : false,
})

const js = new TextDecoder().decode(result.outputFiles[0].contents)
const template = readFileSync('template.html', 'utf8')
const PLACEHOLDER = '__FCHAT_BUNDLE__'
const html = template.replace(PLACEHOLDER, () => js.replace(/<\/script/gi, '<\\/script'))

mkdirSync('dist', { recursive: true })
writeFileSync('dist/index.html', html)
console.log(`Built dist/index.html (${(html.length / 1024).toFixed(1)}KB)`)

if (!isDev) {
  const { execSync } = await import('node:child_process')
  try {
    execSync(`go build -o ${resolve('dist/fchat-relay')} .`, { cwd: 'relay', stdio: 'inherit' })
    console.log('Built dist/fchat-relay')
  } catch {
    console.warn('Skipping relay build (Go not available)')
  }
}
