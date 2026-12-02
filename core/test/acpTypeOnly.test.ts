import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

const sdk = '@agentclientprotocol/sdk'
// Any string literal or template fragment naming the SDK scope is a runtime reference, unless it
// is the specifier of an `import type` / `export type` declaration. This catches
// require, require.resolve, createRequire(...)(...), module.require, aliases via
// a constant and split literals such as '@agentclientprotocol/' + 'sdk'.
const namesSdk = (node: ts.Node) =>
  (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && node.text.includes('@agentclientprotocol')

function isTypeOnlySpecifier(node: ts.Node): boolean {
  const parent = node.parent
  if (ts.isImportDeclaration(parent)) return parent.moduleSpecifier === node && Boolean(parent.importClause?.isTypeOnly)
  if (ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node && parent.isTypeOnly
  return false
}

function forbiddenImports(source: string, file: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  function visit(node: ts.Node): void {
    if (namesSdk(node) && !isTypeOnlySpecifier(node)) {
      hits.push(file + ':' + (tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1))
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return hits
}

it('detects SDK references that bypass import type', () => {
  for (const use of [
    "import * as acp from 'SDK'", "import 'SDK'", "import { type Client } from 'SDK'",
    "export * from 'SDK/v1'", "import acp = require('SDK')", "await import('SDK')", "require('SDK')",
    "type T = import('SDK').Client", "require.resolve('SDK')", "createRequire(import.meta.url)('SDK')",
    "const load = createRequire(import.meta.url); load('SDK')", "module.require('SDK')",
    "const name = 'SDK'; require(name)", "require(`SDK`)", "require('@agentclientprotocol/' + 'sdk')",
  ]) expect(forbiddenImports(use.replace('SDK', sdk), 'sample.ts'), use).toHaveLength(1)
  expect(forbiddenImports(`import type { Client } from '${sdk}'; // require('${sdk}')`, 'sample.ts')).toEqual([])
  expect(forbiddenImports(`export type { Client } from '${sdk}/v1'`, 'sample.ts')).toEqual([])
})

it.each([
  "require(`@agentclientprotocol/${'sdk'}`)",
  "require(`${prefix}@agentclientprotocol/${'sdk'}`)",
  "require(`${prefix}@agentclientprotocol/sdk`)",
])('detects SDK references in template fragments: %s', (source) => {
  expect(forbiddenImports(source, 'sample.ts')).toEqual(['sample.ts:1'])
})

it('every import of @agentclientprotocol/sdk under core/src is import type', () => {
  const root = join(__dirname, '../src')
  const hits: string[] = []
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue
    const file = join(entry.parentPath, entry.name)
    hits.push(...forbiddenImports(readFileSync(file, 'utf8'), relative(root, file)))
  }
  expect(hits).toEqual([])
})
