import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'

const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434'
const MODEL = process.env.OLLAMA_MODEL ?? 'llama3.2'

const chatBodySchema = {
  type: 'object',
  required: ['message'],
  properties: {
    message: { type: 'string', minLength: 1, maxLength: 4096 }
  },
  additionalProperties: false
} as const

interface ChatBody {
  message: string
}

interface OllamaChunk {
  message?: { content: string }
  done: boolean
}

export async function chatRoute(app: FastifyInstance): Promise<void> {
  app.post<{ Body: ChatBody }>('/chat', {
    schema: {
      body: chatBodySchema,
      response: {
        200: {
          type: 'object',
          properties: { response: { type: 'string' } }
        }
      }
    }
  }, async (request: FastifyRequest<{ Body: ChatBody }>, reply: FastifyReply) => {
    const { message } = request.body

    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: message }],
        stream: false
      })
    })

    if (!res.ok) {
      const text = await res.text()
      request.log.error({ status: res.status, body: text }, 'Ollama error')
      return reply.status(502).send({ error: 'Ollama request failed' })
    }

    const data = await res.json()
    return { response: data.message.content }
  })

  app.post<{ Body: ChatBody }>('/chat/stream', {
    schema: { body: chatBodySchema }
  }, async (request: FastifyRequest<{ Body: ChatBody }>, reply: FastifyReply) => {
    const { message } = request.body
    const controller = new AbortController()

    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: message }],
        stream: true
      })
    })

    if (!res.ok) {
      const text = await res.text()
      request.log.error({ status: res.status, body: text }, 'Ollama error')
      return reply.status(502).send({ error: 'Ollama request failed' })
    }

    request.raw.once('close', () => {
      request.log.info('Client disconnected — aborting Ollama stream')
      controller.abort()
    })

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    })

    const sendEvent = (payload: object): void => {
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`)
    }

    try {
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        const lines = Buffer.from(chunk).toString('utf8').split('\n').filter(Boolean)
        for (const line of lines) {
          const parsed: OllamaChunk = JSON.parse(line)
          if (parsed.message?.content) {
            sendEvent({ type: 'token', value: parsed.message.content })
          }
          if (parsed.done) {
            sendEvent({ type: 'done' })
          }
        }
      }
    } catch (err) {
      if (err instanceof Error) {
        if (err.name !== 'AbortError') {
          request.log.error(err, 'Streaming error')
          sendEvent({ type: 'error', message: err.message })
        }
      }
    } finally {
      reply.raw.end()
    }
  })
}