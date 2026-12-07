import { readFile } from "node:fs/promises"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { subagentPrompt, type SubagentQuery, type SubagentReply } from "@kinex/mcp/interaction"

const levels = ["minimal", "low", "medium", "high", "xhigh"] as const

/** Answers a program's subagent call with one completion on Pi's model registry: no tools, no session history. */
export async function piSubagent(ctx: ExtensionContext, query: SubagentQuery, signal: AbortSignal): Promise<SubagentReply> {
  const [provider = "", ...id] = (query.model ?? "").split("/")
  const model = query.model ? ctx.modelRegistry.find(provider, id.join("/")) : ctx.model
  if (!model) throw new Error(query.model ? `Pi has no model ${query.model}; name one as provider/model` : "no model is selected in Pi")
  const name = `${model.provider}/${model.id}`
  const reasoning = levels.find(level => level === query.thinking)
  if (query.thinking && query.thinking !== "off" && !reasoning) throw new Error(`unknown thinking level ${query.thinking}; use off, ${levels.join(", ")}`)
  const { text, images } = subagentPrompt(query)
  if (images.length && !model.input.includes("image")) throw new Error(`${name} does not read images`)
  const shown = await Promise.all(images.map(async image =>
    ({ type: "image" as const, mimeType: image.mime, data: (await readFile(image.path, { signal })).toString("base64") })))
  const message = await ctx.modelRegistry.streamSimple(model, { systemPrompt: query.system,
    messages: [{ role: "user", content: [{ type: "text", text }, ...shown], timestamp: Date.now() }] }, { signal, ...(reasoning ? { reasoning } : {}) }).result()
  signal.throwIfAborted()
  if (message.stopReason === "error" || message.stopReason === "aborted") throw new Error(message.errorMessage ?? `${name} returned an error`)
  const reply = message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("")
  if (!reply.trim()) throw new Error(`${name} returned no text`)
  return { text: reply, model: name }
}
