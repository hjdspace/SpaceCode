/**
 * Minimal YAML front-matter parser for Skill and Agent definition files.
 *
 * Handles the shapes the bundled libraries actually use:
 *  - LF **and** CRLF line endings. This is load-bearing: 106 of the 138
 *    front-matter files under `resources/skills-lib/` use CRLF, and a `\n`-only matcher
 *    silently returns null for every one of them.
 *  - A leading UTF-8 BOM. The 21 SKILL.md files in the berkshire pack are
 *    BOM-authored; without stripping, the `^---` anchor never matches and the
 *    scan fallback surfaces the BOM-prefixed `---` line as the description.
 *  - `key: value`
 *  - `key: [a, b]` inline arrays (quotes unwrapped, blank items dropped)
 *  - `key:` followed by an indented `- item` block list
 *  - `key: >-` / `key: |-` (and `>` / `|`) YAML block scalars, including CRLF
 *    and multi-line folded descriptions
 *
 * Returns null when the document has no front-matter block, or when parsing
 * throws. Values are returned as authored — no type coercion beyond the
 * array/quoted-string handling above.
 *
 * Extracted from diverged copies in `skillsService.ts` and `agentsService.ts`;
 * only the `agentsService` copy handled CRLF, so the skills scan path never saw
 * front matter for CRLF-authored skills.
 */
export function parseYamlFrontMatter(content: string): Record<string, any> | null {
  const match = content.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return null

  try {
    const yaml = match[1]
    const result: Record<string, any> = {}
    const lines = yaml.split('\n').map(line => line.replace(/\r$/, ''))

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      // Block-list items are consumed by their key line; skip them and blanks.
      if (!line.trim() || /^\s+-\s/.test(line)) continue

      const colonIndex = line.indexOf(':')
      if (colonIndex === -1) continue

      const key = line.slice(0, colonIndex).trim()
      let value: string | string[] = line.slice(colonIndex + 1).trim()

      if (value === '') {
        // Possibly a YAML block list: following indented "- item" lines.
        const items: string[] = []
        let j = i + 1
        while (j < lines.length && /^\s+-\s/.test(lines[j])) {
          items.push(lines[j].replace(/^\s+-\s/, '').trim().replace(/^['"]|['"]$/g, ''))
          j++
        }
        if (items.length > 0) {
          result[key] = items
          i = j - 1
          continue
        }
        result[key] = ''
        continue
      }

      // YAML block scalar: `>`, `>-`, `|`, `|-`, optional indentation digits and comment.
      const blockScalar = value.match(/^([|>])([+-]?)(\d*)\s*(?:#.*)?$/)
      if (blockScalar) {
        const style = blockScalar[1]
        const chomp = blockScalar[2]
        const blockLines: string[] = []
        let j = i + 1
        let blockIndent: number | null = null
        while (j < lines.length) {
          const next = lines[j]
          if (next.trim() === '') {
            blockLines.push('')
            j++
            continue
          }
          const leading = next.match(/^[ \t]*/)?.[0].length ?? 0
          if (leading === 0) break
          if (blockIndent === null) blockIndent = leading
          if (leading < blockIndent) break
          blockLines.push(next.slice(blockIndent))
          j++
        }
        while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
          blockLines.pop()
        }
        let text: string
        if (style === '|') {
          text = blockLines.join('\n')
        } else {
          let folded = ''
          for (let k = 0; k < blockLines.length; k++) {
            const current = blockLines[k]
            if (k === 0) folded = current
            else if (current === '') folded += '\n'
            else if (blockLines[k - 1] === '') folded += current
            else folded += ` ${current}`
          }
          text = folded
        }
        if (chomp === '+') text += '\n'
        result[key] = text
        i = j - 1
        continue
      }

      if (value.startsWith('[') && value.endsWith(']')) {
        value = value
          .slice(1, -1)
          .split(',')
          .map(item => item.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean)
      } else if (value.startsWith('"') || value.startsWith("'")) {
        value = value.slice(1, -1)
      }

      result[key] = value
    }

    return result
  } catch {
    return null
  }
}
