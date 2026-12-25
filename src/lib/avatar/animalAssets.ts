/**
 * 队友动物头像的静态素材路径。
 *
 * 素材为 AI 生成的毛毡玩偶头像（米色背景、正面构图），统一压到 256×256 webp
 * 后放在 `public/avatars/<animal>.webp`（20 个合计约 140KB）。原图留在
 * `outputs/imagegen/`（已 gitignore），只有压缩后的成品进版本库。
 *
 * 路径用 `document.baseURI` 拼，生产环境 file:// 加载与开发环境 vite 的 public/
 * 都走同一套相对路径。
 */
import type { TeammateAvatarAnimal } from '@/shared/teammateAvatar'

export function animalAvatarAssetPath(animal: TeammateAvatarAnimal): string {
  return `avatars/${animal}.webp`
}

export function animalAvatarAssetUrl(animal: TeammateAvatarAnimal, base: string): string {
  return new URL(animalAvatarAssetPath(animal), base).href
}
