// @vitest-environment node
/**
 * 头像素材与动物清单必须一一对应：新增动物时漏了 public/avatars/<animal>.webp，
 * 界面上会变成空白圆，这里直接钉住文件存在性。
 */
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { animalAvatarAssetPath } from '../animalAssets'
import { TEAMMATE_AVATAR_ANIMALS } from '@/shared/teammateAvatar'

const publicDir = path.resolve(import.meta.dirname, '../../../../public')

describe('animal avatar assets', () => {
  it('ships one non-trivial webp per supported animal', () => {
    for (const animal of TEAMMATE_AVATAR_ANIMALS) {
      const file = path.join(publicDir, animalAvatarAssetPath(animal))
      expect(existsSync(file), file).toBe(true)
      expect(statSync(file).size, file).toBeGreaterThan(1000)
    }
  })

  it('builds urls relative to the document base', () => {
    expect(animalAvatarAssetPath('cat')).toBe('avatars/cat.webp')
  })
})
