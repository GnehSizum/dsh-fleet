import type { Context } from '@deepseek-ai/cordis'
import { Config, type DeploymentConfig } from './deployment.ts'
import { FleetRuntime } from './app/runtime.ts'

export const name = 'dsh-fleet'
export const inject = ['agents', 'tools']
export { Config }

export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  new FleetRuntime(ctx, Config(config)).mount()
}
