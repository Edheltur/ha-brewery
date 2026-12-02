import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'

const bundle = await readFile(new URL('./dist/brewery-vue-poc.js', import.meta.url))
console.log(`JS including shadow CSS: ${bundle.length} B, gzip: ${gzipSync(bundle).length} B`)
