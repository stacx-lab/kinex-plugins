import { createServer, createConnection, type Socket } from "node:net"
import { randomUUID } from "node:crypto"
import { mkdtemp, chmod, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { z } from "zod"
import { readLines } from "./ipc.ts"
import type { AskForm } from "./types.ts"
export type { AskForm, Form, FormAnswer } from "./types.ts"
const field = z.discriminatedUnion("type", [z.object({ type: z.literal("boolean"), title: z.string() }).strict(), z.object({ type: z.literal("string"), title: z.string() }).strict()])
const formSchema = z.object({ message: z.string(), properties: z.record(z.string(), field), required: z.array(z.string()) }).strict()
// A program's question to the host's model: text and local image files, never tools.
const querySchema = z.object({ system: z.string(), instruction: z.string(), model: z.string().optional(), thinking: z.string().optional(),
  show: z.array(z.union([z.object({ name: z.string(), text: z.string() }).strict(),
    z.object({ name: z.string(), image: z.object({ path: z.string(), mime: z.string() }).strict() }).strict()])) }).strict()
const replySchema = z.object({ text: z.string(), model: z.string() }).strict()
const requestSchema = z.union([z.object({ token: z.string(), id: z.string(), form: formSchema }).strict(),
  z.object({ token: z.string(), id: z.string(), subagent: querySchema }).strict()])
const responseSchema = z.object({ id: z.string(), answer: z.record(z.string(), z.union([z.string(), z.boolean()])).optional() }).strict()
const subagentResponseSchema = z.object({ id: z.string(), reply: replySchema.optional(), error: z.string().optional() }).strict()
export type SubagentQuery = z.infer<typeof querySchema>
export type SubagentReply = z.infer<typeof replySchema>
export type AskSubagent = (query: SubagentQuery, signal: AbortSignal) => Promise<SubagentReply>

/** The text a subagent reads and the image files shown with it, in order. */
export function subagentPrompt(query: Pick<SubagentQuery, "instruction" | "show">) {
  const images = query.show.flatMap(item => "image" in item ? [item.image] : [])
  const shown = query.show.map(item => "image" in item ? `${item.name}: image ${images.indexOf(item.image) + 1}` : `${item.name}: ${item.text}`)
  return { text: [query.instruction, ...(shown.length ? ["", ...shown] : [])].join("\n"), images }
}

export async function serveInteraction(handler: AskForm, subagent?: AskSubagent) {
  const root = await mkdtemp(path.join(tmpdir(), "kinex-ui-"))
  await chmod(root, 0o700)
  const socketPath = path.join(root, "ui.sock"), token = randomUUID()
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    const abort = new AbortController()
    socket.on("error", () => {})
    socket.on("close", () => { sockets.delete(socket); abort.abort(new Error("Kinex interaction disconnected")) })
    let received = false
    readLines(socket, value => {
      if (received) { socket.destroy(); return }
      received = true
      const request = requestSchema.parse(value)
      if (request.token !== token) { socket.destroy(); return }
      const reply = (body: object) => { if (!socket.destroyed) socket.end(JSON.stringify({ id: request.id, ...body }) + "\n") }
      if ("form" in request) { void handler(request.form, abort.signal).then(answer => reply({ answer }), () => reply({})); return }
      // A failed judgment is the program's to handle, so its reason travels back.
      void (async () => {
        if (!subagent) throw new Error("this host runs no subagents")
        return replySchema.parse(await subagent(request.subagent, abort.signal))
      })().then(result => reply({ reply: result }), error => reply({ error: error instanceof Error ? error.message : String(error) }))
    })
  })
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve) })
    await chmod(socketPath, 0o600)
  } catch (error) { server.close(); await rm(root, { recursive: true, force: true }); throw error }
  let disposed: Promise<void> | undefined
  return { socketPath, token, dispose: () => disposed ??= (async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })() }
}

// One request and at most one reply per connection; a closed connection is no reply.
function exchange(socketPath: string, message: object, signal: AbortSignal, timeout: number) {
  return new Promise<unknown>((resolve, reject) => {
    signal.throwIfAborted()
    const socket = createConnection(socketPath)
    let settled = false
    const abort = () => socket.destroy(new Error("Kinex interaction cancelled"))
    signal.addEventListener("abort", abort, { once: true })
    socket.setTimeout(timeout, () => socket.destroy(new Error("Kinex interaction timed out")))
    socket.on("connect", () => socket.write(JSON.stringify(message) + "\n"))
    socket.on("error", error => { if (!settled) { settled = true; reject(error) } })
    socket.on("close", () => {
      signal.removeEventListener("abort", abort)
      if (!settled) { settled = true; resolve(undefined) }
    })
    readLines(socket, value => {
      if (signal.aborted) { abort(); return }
      settled = true; resolve(value); socket.end()
    })
  })
}

export function remoteForm(socketPath: string, token: string): AskForm {
  return async (form, signal) => {
    const id = randomUUID()
    const value = await exchange(socketPath, { id, token, form }, signal, 300_000)
    if (value === undefined) return undefined
    const response = responseSchema.parse(value)
    if (response.id !== id) throw new Error("Kinex interaction reply does not match its request")
    const valid = response.answer && form.required.every(key => typeof response.answer?.[key] === form.properties[key]?.type)
    return valid ? response.answer : undefined
  }
}

/** Programs' subagent calls, answered by the host that serves the interaction socket. Core bounds each call. */
export function remoteSubagent(socketPath: string, token: string, system: string): (query: Omit<SubagentQuery, "system">, signal: AbortSignal) => Promise<SubagentReply> {
  return async (query, signal) => {
    const id = randomUUID()
    const value = await exchange(socketPath, { id, token, subagent: { ...query, system } }, signal, 660_000)
    signal.throwIfAborted()
    const response = subagentResponseSchema.parse(value ?? { id })
    if (response.id !== id || !response.reply) throw new Error(response.error ?? "the host gave no subagent reply")
    return response.reply
  }
}
