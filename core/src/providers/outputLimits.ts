// Head limits in UTF-16 code units. A single marker can follow a capped head.
export const ASSISTANT_TEXT_LIMIT = 1024 * 1024
export const TOOL_OUTPUT_LIMIT = 256 * 1024
export const SESSION_TOOL_OUTPUT_LIMIT = 4 * 1024 * 1024
export const TRUNCATION_MARKER = '\n… [output truncated]'
// Bound metadata even if a process keeps sending output for tools that never complete.
const MAX_BUFFERED_TOOLS = 4096

export function outputHead(text: string, limit: number): string {
  const last = text.charCodeAt(limit - 1)
  const next = text.charCodeAt(limit)
  const end = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? limit - 1 : limit
  // Copy retained text so it doesn't keep a potentially oversized protocol line alive.
  return Buffer.from(text.slice(0, end), 'utf16le').toString('utf16le')
}

export function capToolOutput(text: string): string {
  return text.length <= TOOL_OUTPUT_LIMIT ? text : outputHead(text, TOOL_OUTPUT_LIMIT) + TRUNCATION_MARKER
}

export class AssistantOutputBudget {
  private remaining = ASSISTANT_TEXT_LIMIT
  private truncated = false

  take(text: string): string {
    if (this.truncated) return ''
    if (text.length > this.remaining) {
      this.truncated = true
      return outputHead(text, this.remaining) + TRUNCATION_MARKER
    }
    this.remaining -= text.length
    return outputHead(text, text.length)
  }

  reset(): void {
    this.remaining = ASSISTANT_TEXT_LIMIT
    this.truncated = false
  }
}

type BufferedToolOutput<T> = { value: T; size: number; truncated: boolean }

export class ToolOutputBuffer<T> {
  private readonly outputs = new Map<string, BufferedToolOutput<T>>()
  private size = 0
  droppedEntries = false

  get(id: string): BufferedToolOutput<T> | undefined {
    return this.outputs.get(id)
  }

  update(id: string, retain: (limit: number) => BufferedToolOutput<T>): BufferedToolOutput<T> | undefined {
    const prior = this.outputs.get(id)
    if (prior?.truncated) return prior
    if (!prior && this.outputs.size >= MAX_BUFFERED_TOOLS) {
      this.droppedEntries = true
      return undefined
    }
    const priorSize = prior?.size ?? 0
    const limit = Math.min(TOOL_OUTPUT_LIMIT, SESSION_TOOL_OUTPUT_LIMIT - this.size + priorSize)
    const output = retain(limit)
    this.outputs.set(id, output)
    this.size += output.size - priorSize
    return output
  }

  take(id: string): BufferedToolOutput<T> | undefined {
    const prior = this.outputs.get(id)
    if (prior) {
      this.outputs.delete(id)
      this.size -= prior.size
    }
    return prior
  }

  clear(): void {
    this.outputs.clear()
    this.size = 0
    this.droppedEntries = false
  }
}
