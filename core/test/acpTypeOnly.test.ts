import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

const sdk = '@agentclientprotocol/sdk'
const isSdk = (node: ts.Node | undefined) => node && ts.isStringLiteralLike(node)
  && (node.text === sdk || node.text.startsWith(sdk + '/'))

function moduleToCheck(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) return node.moduleSpecifier
  if (ts.isExportDeclaration(node) && !node.isTypeOnly) return node.moduleSpecifier
  if (ts.isExternalModuleReference(node)) return node.expression
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal
  if (ts.isCallExpression(node)) {
    const fn = node.expression
    if (fn.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(fn) && fn.text === 'require')) return node.arguments[0]
  }
}

function forbiddenImports(source: string, file: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest)
  const hits: string[] = []
  function visit(node: ts.Node): void {
    if (isSdk(moduleToCheck(node))) {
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
    "type T = import('SDK').Client",
  ]) expect(forbiddenImports(use.replace('SDK', sdk), 'sample.ts'), use).toHaveLength(1)
  expect(forbiddenImports(`import type { Client } from '${sdk}'; // require('${sdk}')`, 'sample.ts')).toEqual([])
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
