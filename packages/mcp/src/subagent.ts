import { readFile } from "node:fs/promises"
import type { Subagent } from "@kinex/core"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { subagentPrompt } from "./bridge.ts"

export const subagentInstructions = async () => (await readFile(new URL("./subagent.txt", import.meta.url), "utf8")).trim()

// Transport capability, not client name, decides whether the host's model answers programs.
// Sampling gives the model no tools; core bounds each call with the program's signal.
export function samplingSubagent(server: Server, system: string): Subagent | undefined {
  if (!server.getClientCapabilities()?.sampling) return undefined
  return async (request, signal) => {
    const { text, images } = subagentPrompt(request)
    const shown = await Promise.all(images.map(async image =>
      ({ type: "image" as const, mimeType: image.mime, data: (await readFile(image.path, { signal })).toString("base64") })))
    const result = await server.createMessage({
      systemPrompt: system, maxTokens: 4096,
      // One block suits clients that predate content arrays; images need the array.
      messages: [{ role: "user", content: shown.length ? [{ type: "text", text }, ...shown] : { type: "text", text } }],
      ...(request.model ? { modelPreferences: { hints: [{ name: request.model }] } } : {}),
    }, { signal, timeout: 660_000 })
    signal.throwIfAborted()
    if (result.content.type !== "text" || !result.content.text.trim()) throw new Error(`${result.model} returned no text`)
    return { text: result.content.text, model: result.model }
  }
}
