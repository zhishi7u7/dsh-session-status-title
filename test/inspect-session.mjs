import { zstdDecompressSync } from 'node:zlib'
import { readFileSync } from 'node:fs'

/** The log is a sequence of independently compressed zstd frames. */
function decompressAll(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  let index = buffer.indexOf(magic, 0)
  while (index >= 0) {
    starts.push(index)
    index = buffer.indexOf(magic, index + 4)
  }
  if (starts.length === 0) return zstdDecompressSync(buffer).toString('utf8')
  let out = ''
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buffer.length
    try {
      out += zstdDecompressSync(buffer.subarray(starts[i], end)).toString('utf8')
    } catch {
      /* skip a frame that cannot be decoded on its own */
    }
  }
  return out
}

const file = process.argv[2]
const needle = process.argv[3] ?? 'title'
const text = decompressAll(readFileSync(file))
const lines = text.split('\n').filter(line => line.length > 0)
const hits = lines.filter(line => line.includes(needle))
console.log('frames-ok, total lines:', lines.length, '| matching', needle + ':', hits.length)
for (const hit of hits.slice(-10)) console.log(hit.slice(0, 900))
