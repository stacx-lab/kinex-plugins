import type { KinexRuntime } from "@kinex/core"
import type { KinexContribution } from "@kinex/core/integration"

export interface KinexComposition {
  builtinSkillRoots?: readonly string[]
  builtinLibRoots?: readonly string[]
  reservedToolNames?: readonly string[]
  /** The adapter adds a contribution named "host" for host capabilities; other ids are free. */
  contributions(runtime: KinexRuntime): readonly KinexContribution[]
}
