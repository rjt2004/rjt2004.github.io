'use strict'

const fs = require('fs')
const path = require('path')
const sharp = require('sharp')

const ROOT = path.resolve(__dirname, '..')
const POSTS_DIR = path.join(ROOT, 'source', '_posts')
const RATIO = 3 / 2
const BACKGROUND = { r: 255, g: 255, b: 255, alpha: 1 }

function walk(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name)
    return entry.isDirectory() ? walk(full) : [full]
  })
}

function readHomeCover(file) {
  const text = fs.readFileSync(file, 'utf8')
  const frontMatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!frontMatter) return ''
  const match = frontMatter[1].match(/^home_cover:\s*(.+?)\s*$/m)
  return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : ''
}

function resolveCover(postFile, cover) {
  if (!cover) return ''
  if (/^(https?:)?\/\//.test(cover) || cover.startsWith('/')) return ''
  const postDir = path.dirname(postFile)
  if (cover.startsWith('../') || cover.startsWith('./')) return path.resolve(postDir, cover)
  return path.join(postDir, path.basename(postFile, '.md'), cover)
}

async function normalize(file) {
  const meta = await sharp(file).metadata()
  if (!meta.width || !meta.height) return

  const ratio = meta.width / meta.height
  if (Math.abs(ratio - RATIO) < 0.005) return

  let left = 0
  let right = 0
  let top = 0
  let bottom = 0

  if (ratio > RATIO) {
    const targetHeight = Math.round(meta.width / RATIO)
    const padding = targetHeight - meta.height
    top = Math.floor(padding / 2)
    bottom = padding - top
  } else {
    const targetWidth = Math.round(meta.height * RATIO)
    const padding = targetWidth - meta.width
    left = Math.floor(padding / 2)
    right = padding - left
  }

  const pipeline = sharp(file).extend({ top, bottom, left, right, background: BACKGROUND })
  const ext = path.extname(file).toLowerCase()
  let buffer

  if (ext === '.jpg' || ext === '.jpeg') {
    buffer = await pipeline.jpeg({ quality: 95 }).toBuffer()
  } else if (ext === '.png') {
    buffer = await pipeline.png().toBuffer()
  } else if (ext === '.webp') {
    buffer = await pipeline.webp({ quality: 95 }).toBuffer()
  } else {
    throw new Error(`Unsupported image format: ${file}`)
  }

  const tempFile = `${file}.tmp`
  fs.writeFileSync(tempFile, buffer)
  fs.renameSync(tempFile, file)
  console.log(
    `padded ${path.relative(ROOT, file)}: ${meta.width}x${meta.height} -> ` +
    `${meta.width + left + right}x${meta.height + top + bottom}`
  )
}

async function main() {
  const posts = walk(POSTS_DIR).filter((file) => file.endsWith('.md'))
  const covers = new Set()

  for (const post of posts) {
    const cover = resolveCover(post, readHomeCover(post))
    if (cover) covers.add(cover)
  }

  for (const cover of covers) {
    if (!fs.existsSync(cover)) {
      console.warn(`missing cover: ${path.relative(ROOT, cover)}`)
      continue
    }
    await normalize(cover)
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
