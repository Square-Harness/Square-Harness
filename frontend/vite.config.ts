// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'

// Every browser that runs this interface reads WOFF2; do not ship KaTeX's
// WOFF and TTF duplicates inside the Python package.
function katexWoff2Only(): Plugin {
  return {
    name: 'katex-woff2-only',
    enforce: 'pre',
    transform(code, id) {
      if (!/katex(\.min)?\.css$/.test(id)) return null
      return code
        .replace(/,\s*url\([^)]*\.woff\)\s*format\(["']woff["']\)/g, '')
        .replace(/,\s*url\([^)]*\.ttf\)\s*format\(["']truetype["']\)/g, '')
    },
  }
}

// pdf.js decodes fax (CCITT), JBIG2 and JPEG 2000 images, which scanned books are made of, with decoders it loads by
// name from one folder. The page's policy forbids WebAssembly, so the plain JavaScript builds are shipped, with
// their licences, under /pdfjs/ (PdfView's `wasmUrl`).
function pdfjsDecoders(): Plugin {
  const files = ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js', 'LICENSE_JBIG2', 'LICENSE_PDFJS_JBIG2',
    'LICENSE_OPENJPEG', 'LICENSE_PDFJS_OPENJPEG']
  // A licence keeps its words; only trailing spaces go (the repository refuses whitespace errors).
  const served = (name: string) => {
    const licence = name.startsWith('LICENSE')
    const data = readFileSync('node_modules/pdfjs-dist/wasm/' + name)
    return { path: 'pdfjs/' + name + (licence ? '.txt' : ''), licence,
      source: licence ? data.toString('utf8').replace(/[ \t]+$/gm, '') : data }
  }
  return {
    name: 'pdfjs-decoders',
    generateBundle() {
      for (const name of files) {
        const { path, source } = served(name)
        this.emitFile({ type: 'asset', fileName: path, source })
      }
    },
    // `npm run dev` serves the same files, at the same addresses, as the build.
    configureServer(server) {
      const byPath = new Map(files.map((name) => [served(name).path, name]))
      server.middlewares.use((request, response, next) => {
        const name = byPath.get((request.url ?? '').split('?')[0].replace(/^\//, ''))
        if (!name || (request.method !== 'GET' && request.method !== 'HEAD')) return next()
        const { licence, source } = served(name)
        response.setHeader('Content-Type', licence ? 'text/plain; charset=utf-8' : 'text/javascript; charset=utf-8')
        response.end(request.method === 'HEAD' ? undefined : source)
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), katexWoff2Only(), pdfjsDecoders()],
  base: '/',
  build: {
    outDir: '../mathagent/gui/static',
    emptyOutDir: true,
    assetsDir: 'assets',
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
  server: {
    port: 5173,
    // `npm run dev` talks to a running `square-harness --gui` (default port 8765).
    proxy: { '/api': { target: 'http://127.0.0.1:8765', changeOrigin: false } },
  },
})
