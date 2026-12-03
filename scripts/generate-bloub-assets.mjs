/**
 * 生成 bloub 头像的预染色素材（public/bloub/<hex>/）。
 *
 * PlushBot 运行时会用 canvas 给灰色 webp 染色，但生产环境渲染器是 file:// 加载，
 * canvas 会被污染导致染色失败、头像整体不可见。这里在构建期用 bloub 导出的
 * tintRamp（与运行时完全同一套 LUT）+ sharp 预先染色，运行时只按头色选目录。
 *
 * 必须覆盖 src/shared/teammateAvatar.ts 的 TEAMMATE_AVATAR_PRETINTED_COLORS；
 * 该一致性由 src/shared/__tests__/teammateAvatar.test.ts 钉住。
 *
 * 产物目录 gitignore（体积原因），`npm run predev` / `prebuild` 自动重新生成。
 */
import { readdir, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tintRamp } from '@norbert_bodziony/bloub/plush'
import sharp from 'sharp'

// 与 TEAMMATE_AVATAR_HUE_COLORS 保持一致（测试钉住同步）
const COLORS = [
  '#e8483f',
  '#f08a24',
  '#f0b429',
  '#8ece34',
  '#3ecf8e',
  '#2fbfa0',
  '#3b93f0',
  '#5d67ee',
  '#8b5cf6',
  '#e152b0',
]

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const ASSET_DIR = path.join(ROOT, 'node_modules', '@norbert_bodziony', 'bloub', 'dist', 'package', 'assets')
const OUTPUT_DIR = path.join(ROOT, 'public', 'bloub')
const TINTED_FILES = ['boule.webp']
const PASSTHROUGH_FILES = ['fred-oeil0-x.webp', 'fred-oeil0-y.webp']
const MAX_SIZE = 192

async function tintFile(sourcePath, hex, outputPath) {
  const ramp = tintRamp(hex)
  const { data, info } = await sharp(sourcePath)
    .resize({ width: MAX_SIZE, height: MAX_SIZE, fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  for (let index = 0; index < data.length; index += 4) {
    const lutIndex = data[index] * 3
    data[index] = ramp[lutIndex]
    data[index + 1] = ramp[lutIndex + 1]
    data[index + 2] = ramp[lutIndex + 2]
  }
  const out = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
    .webp({ quality: 82 })
    .toBuffer()
  await writeFile(outputPath, out)
}

async function main() {
  const assetNames = await readdir(ASSET_DIR)
  TINTED_FILES.push(...assetNames.filter((name) => name.startsWith('forme-')))
  let count = 0
  for (const hex of COLORS) {
    const dir = path.join(OUTPUT_DIR, hex.slice(1))
    await mkdir(dir, { recursive: true })
    for (const file of TINTED_FILES) {
      await tintFile(path.join(ASSET_DIR, file), hex, path.join(dir, file))
      count += 1
    }
    for (const file of PASSTHROUGH_FILES) {
      await writeFile(path.join(dir, file), await sharp(path.join(ASSET_DIR, file)).toBuffer())
      count += 1
    }
  }
  console.log(`bloub assets: ${COLORS.length} colors x ${count / COLORS.length} files -> public/bloub/`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
