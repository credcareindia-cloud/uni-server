/**
 * A local Ollama model as an AI SDK language model.
 *
 * Small thinking models are slow and unreliable with free-form tool calls: they reason for minutes,
 * then guess a whole batch of calls at once. Here each turn is one JSON object that Ollama is forced
 * to produce: a short plan, then either one tool with arguments that fit its schema, or the reply.
 * The model therefore sees every result before it decides the next step.
 */
import { randomUUID } from 'node:crypto'
import { parsePartialJson, type LanguageModel } from 'ai'

type Model = Extract<Exclude<LanguageModel, string>, { specificationVersion: 'v4' }>
type CallOptions = Parameters<Model['doStream']>[0]
type StreamPart = Awaited<ReturnType<Model['doStream']>>['stream'] extends ReadableStream<infer P> ? P : never
type Json = Record<string, any>

interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  images?: string[]
  tool_name?: string
}

export interface LocalModelOptions {
  baseUrl: string
  contextTokens: number
}

const REPLY = 'reply'
const FORMAT_NOTE = `

How you answer
Every turn, write one JSON object: {"plan": "what is done and what is still left", "name": "a tool name or ${REPLY}", "arguments": {}}.
Use one tool per turn and wait for its result. Leave out optional arguments you have no value for. Use "${REPLY}" with {"text": "..."} once everything asked is done, or when no tool is needed.`

/** Keep only what Ollama's grammar understands. Descriptions still reach the model through the tool list. */
function grammar(schema: Json): Json {
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) return { anyOf: (schema.anyOf ?? schema.oneOf).map(grammar) }
  const out: Json = {}
  for (const key of ['type', 'enum', 'const', 'required', 'minItems', 'maxItems']) if (key in schema) out[key] = schema[key]
  if (schema.items && typeof schema.items === 'object') out.items = grammar(schema.items)
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties as Json).map(([key, value]) => [key, grammar(value)]))
    out.additionalProperties = false
  } else if (schema.type === 'object') {
    out.additionalProperties = schema.additionalProperties && typeof schema.additionalProperties === 'object' ? grammar(schema.additionalProperties) : true
  }
  return out
}

function step(name: string, args: Json): Json {
  return {
    type: 'object',
    properties: { plan: { type: 'string', maxLength: 240 }, name: { const: name }, arguments: args },
    required: ['plan', 'name', 'arguments'],
    additionalProperties: false,
  }
}

function base64(data: unknown): string | null {
  if (typeof data === 'string') return data.replace(/^data:[^,]*,/, '')
  if (data instanceof Uint8Array) return Buffer.from(data).toString('base64')
  if (data instanceof URL && data.protocol === 'data:') return data.href.replace(/^data:[^,]*,/, '')
  return null
}

function imageOf(part: { mediaType: string; data: unknown }): string | null {
  if (!part.mediaType.startsWith('image')) return null
  const data = part.data as { type?: string; data?: unknown; url?: unknown }
  return base64(data?.type === 'data' ? data.data : data?.type === 'url' ? data.url : data)
}

function toOllama(prompt: CallOptions['prompt'], maxChars: number): OllamaMessage[] {
  const messages: OllamaMessage[] = []
  for (const message of prompt) {
    if (message.role === 'system') {
      messages.push({ role: 'system', content: message.content + FORMAT_NOTE })
    } else if (message.role === 'user') {
      const text: string[] = []
      const images: string[] = []
      for (const part of message.content) {
        if (part.type === 'text') text.push(part.text)
        else {
          const image = imageOf(part)
          if (image) images.push(image)
        }
      }
      messages.push({ role: 'user', content: text.join('\n'), ...(images.length ? { images } : {}) })
    } else if (message.role === 'assistant') {
      let plan = ''
      for (const part of message.content) {
        if (part.type === 'reasoning') plan = part.text
        // Earlier turns are shown in the same shape the model has to produce.
        else if (part.type === 'text' && part.text.trim()) messages.push({ role: 'assistant', content: JSON.stringify({ plan, name: REPLY, arguments: { text: part.text } }) })
        else if (part.type === 'tool-call') messages.push({ role: 'assistant', content: JSON.stringify({ plan, name: part.toolName, arguments: part.input ?? {} }) })
      }
    } else {
      for (const part of message.content) {
        if (part.type !== 'tool-result') continue
        const { output } = part
        const images: string[] = []
        let text = ''
        if (output.type === 'text') text = output.value
        else if (output.type === 'error-text') text = `Error: ${output.value}`
        else if (output.type === 'json' || output.type === 'error-json') text = JSON.stringify(output.value)
        else if (output.type === 'execution-denied') text = output.reason ?? 'Not allowed.'
        else {
          for (const item of output.value) {
            if (item.type === 'text') text += item.text
            else if (item.type === 'file') {
              const image = imageOf(item)
              if (image) images.push(image)
            }
          }
        }
        messages.push({ role: 'tool', tool_name: part.toolName, content: text })
        if (images.length) messages.push({ role: 'user', content: 'This is the page you opened.', images })
      }
    }
  }

  // Only the two newest pictures stay, and older results are shortened once the context gets full.
  let pictures = 0
  let recent = 0
  let total = messages.reduce((sum, m) => sum + m.content.length, 0)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message.images && (pictures += 1) > 2) delete message.images
    if (message.role === 'tool' && (recent += 1) > 3 && total > maxChars && message.content.length > 500) {
      total -= message.content.length - 500
      message.content = `${message.content.slice(0, 500)}… [shortened, read it again if needed]`
    }
  }
  return messages
}

/** Calls made since the person's message, newest first. */
function recentCalls(messages: OllamaMessage[]): Array<{ name: string; key: string }> {
  const calls: Array<{ name: string; key: string }> = []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user' && !messages[i].images) break
    if (messages[i].role !== 'assistant') continue
    const { name, arguments: args } = JSON.parse(messages[i].content) as Json
    calls.push({ name: String(name), key: JSON.stringify([name, args]) })
  }
  return calls
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      if (line) yield JSON.parse(line) as Json
    }
  }
  if (buffer.trim()) yield JSON.parse(buffer) as Json
}

export function localModel(modelId: string, { baseUrl, contextTokens }: LocalModelOptions): Model {
  async function* run(options: CallOptions): AsyncGenerator<StreamPart> {
    const messages = toOllama(options.prompt, contextTokens * 1.8)
    // A tool called twice with the same input since the last change is taken away, so the work moves on.
    const calls = recentCalls(messages)
    const lastChange = calls.findIndex((c) => /^(add|change|set|create|update|remove)_/.test(c.name))
    const reads = lastChange < 0 ? calls : calls.slice(0, lastChange)
    const repeated = new Set(reads.filter((c, i) => reads.findIndex((o) => o.key === c.key) !== i).map((c) => c.name))
    const functions = (options.tools ?? []).flatMap((t) => (t.type === 'function' && !repeated.has(t.name) ? [t] : []))
    const replyOnly = options.toolChoice?.type === 'none' || !functions.length
    const reply = step(REPLY, { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false })
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: options.abortSignal,
      body: JSON.stringify({
        model: modelId,
        // An already closed thinking block makes the model answer straight away. "think: false" alone does not.
        messages: [...messages, { role: 'assistant', content: '<think>\n\n</think>\n\n' }],
        tools: functions.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
        format: replyOnly ? reply : { anyOf: [...functions.map((t) => step(t.name, grammar(t.inputSchema as Json))), reply] },
        think: false,
        stream: true,
        keep_alive: '20m',
        options: { num_ctx: contextTokens, temperature: 0.2, num_predict: 4000 },
      }),
    })
    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '')
      throw new Error(detail.slice(0, 300) || `Ollama answered ${response.status}`)
    }

    yield { type: 'stream-start', warnings: [] }
    const planId = `plan_${randomUUID()}`
    const textId = `text_${randomUUID()}`
    let raw = ''
    let plan = ''
    let text = ''
    let planState: 'none' | 'open' | 'closed' = 'none'
    let last: Json = {}
    let action: Json = {}

    for await (const chunk of lines(response.body)) {
      if (chunk.error) throw new Error(String(chunk.error))
      last = chunk
      raw += chunk.message?.content ?? ''
      const parsed = await parsePartialJson(raw)
      action = parsed.value && typeof parsed.value === 'object' ? (parsed.value as Json) : {}
      if (typeof action.plan === 'string' && action.plan.length > plan.length) {
        if (planState === 'none') yield { type: 'reasoning-start', id: planId }
        planState = 'open'
        yield { type: 'reasoning-delta', id: planId, delta: action.plan.slice(plan.length) }
        plan = action.plan
      }
      if (planState === 'open' && 'name' in action) {
        planState = 'closed'
        yield { type: 'reasoning-end', id: planId }
      }
      const written = action.name === REPLY && action.arguments ? action.arguments.text : undefined
      if (typeof written === 'string' && written.length > text.length) {
        if (!text) yield { type: 'text-start', id: textId }
        yield { type: 'text-delta', id: textId, delta: written.slice(text.length) }
        text = written
      }
    }
    if (planState === 'open') yield { type: 'reasoning-end', id: planId }
    if (text) yield { type: 'text-end', id: textId }

    const cutOff = last.done_reason === 'length'
    const isCall = !cutOff && typeof action.name === 'string' && action.name !== REPLY
    if (isCall) yield { type: 'tool-call', toolCallId: `call_${randomUUID()}`, toolName: action.name, input: JSON.stringify(action.arguments ?? {}) }
    else if (!text) throw new Error(cutOff ? 'The answer was too long for the local model. Ask for a smaller part of the work.' : 'The local model gave an empty answer. Try again.')
    yield {
      type: 'finish',
      finishReason: { unified: cutOff ? 'length' : isCall ? 'tool-calls' : 'stop', raw: last.done_reason },
      usage: {
        inputTokens: { total: last.prompt_eval_count, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: last.eval_count, text: last.eval_count, reasoning: undefined },
      },
    }
  }

  return {
    specificationVersion: 'v4',
    provider: 'ollama',
    modelId,
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('The local model only streams.')
    },
    doStream: async (options) => {
      const parts = run(options)
      const first = await parts.next()
      return {
        stream: new ReadableStream<StreamPart>({
          start: (controller) => {
            if (!first.done) controller.enqueue(first.value)
          },
          pull: async (controller) => {
            try {
              const next = await parts.next()
              if (next.done) controller.close()
              else controller.enqueue(next.value)
            } catch (error) {
              controller.enqueue({ type: 'error', error })
              controller.close()
            }
          },
          cancel: async () => void (await parts.return(undefined)),
        }),
      }
    },
  }
}
